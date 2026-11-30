import { auth } from "@/auth";
import { contributionPct } from "@/lib/taskProgress";
import { progressBar } from "@/lib/progressBar";
import { commentMentionIds, splitCommentBody } from "@/lib/commentBody";
import { prisma } from "@/lib/prisma";
import { absoluteUrl as absoluteUrlFromApp } from "@/lib/appUrl";
import { LIVE_PROJECT_WHERE } from "@/lib/permissions";
import { sendPushToUser } from "@/lib/push";
import { sendGroupAlert, sendDirectAlert, getWhatsAppStatus, whatsAppFailureReason } from "@/lib/whatsapp";
import { getAppCountryCode, getWhatsAppSettings } from "@/lib/appSettings";
import { isCurrentlyWorkingHour, isWorkingMoment, localDateKey, localParts } from "@/lib/workingHours";
import { getHeaderAlertTasks } from "@/lib/headerAlerts";
import { getAgendaCounts, getPmProjectsSummary, getProjectsSummary, groupPmSummaries, type PmProjectSummary } from "@/lib/agendaSummary";
import type { Actor } from "@/lib/permissions";
import { getProjectForecast } from "@/lib/scheduleForecast";
import { projectStatus } from "@/lib/scheduleVarianceLabel";

// Estado único del proyecto para WhatsApp (mismo texto que el badge de la app).
// Caras (no círculos): los círculos 🟢🟡🔴 se confundían con los cuadrados 🟩🟨🟥 de la barra.
function statusWaText(health: keyof typeof HEALTH_LABEL, days: number | null) {
  const { label, tone } = projectStatus(health, days);
  return `${tone === "ok" ? "😀" : tone === "warn" ? "😐" : "😡"} ${label}`;
}
import { HEALTH_LABEL } from "@/lib/projectHealth";
import type { NotificationType, TaskStatus } from "@prisma/client";

// Escalamiento acordado con el usuario: lo grave (vencidas, bloqueos,
// devoluciones) va al grupo del proyecto (o al de por defecto), mencionando a los
// involucrados y al PM, todo junto en UN mensaje a la hora del resumen diario. Lo que solo le compete a
// una persona (por vencer, etc. — antes iba directo a
// su WhatsApp evento por evento) ya NO se manda individual: queda en el
// resumen diario (ver dispatchDailyDigests más abajo) para no saturarle el
// WhatsApp con un mensaje por cada cosa. Sigue creando la Notification
// in-app y el push de todos modos, eso no cambió.
// Excepciones con WhatsApp directo: revisión (sendReviewWhatsApp) y asignación en horario laboral (notifyAssignment).
const GROUP_ALERT_TYPES: NotificationType[] = ["OVERDUE", "BLOCKED", "RETURNED", "LATE_START_CRITICAL"];

// Secciones de cada proyecto en el mensaje único de alertas de grupo, en orden de importancia.
const GROUP_SECTIONS: { type: NotificationType; title: string }[] = [
  { type: "OVERDUE", title: "🔴 *VENCIDAS*" },
  { type: "LATE_START_CRITICAL", title: "🟡 *INICIO RETRASADO HACE DÍAS*" },
  { type: "BLOCKED", title: "🔒 *BLOQUEADAS*" },
  { type: "RETURNED", title: "↩️ *DEVUELTAS*" },
];

// El link va SIEMPRE al final (después de las menciones, ver sendGroupAlert)
// en su propia línea con protocolo completo — así el detector de URLs de
// WhatsApp lo reconoce como clickeable.
function absoluteUrl(url?: string) {
  if (!url) return undefined;
  return absoluteUrlFromApp(url) ?? undefined;
}

async function resolveProjectGroupJid(projectId: string) {
  const [project, { groupJid: defaultGroupJid }] = await Promise.all([
    prisma.project.findUnique({ where: { id: projectId }, select: { whatsappGroupJid: true, hidden: true } }),
    getWhatsAppSettings(),
  ]);
  // Los proyectos ocultos nunca avisan a un grupo, ni al propio ni al por defecto.
  if (project?.hidden) return null;
  return project?.whatsappGroupJid ?? defaultGroupJid;
}

// Las alertas graves de grupo no salen sueltas: se guardan y se mandan todas juntas, en un solo
// mensaje por grupo, a la hora del resumen diario (ver dispatchGroupAlertDigest).
async function dispatchGroup(groupJid: string, type: NotificationType, message: string, projectId: string, taskId: string | undefined, mentionUserIds: string[]) {
  await prisma.groupAlertItem.create({ data: { groupJid, projectId, taskId, type, message, mentionUserIds: mentionUserIds.join(",") } });
}

// Aviso que le llega al PM solo por su rol (no es responsable ni revisor de la tarea): una línea con
// quiénes son los directos, para que sepa que es supervisión. Null si el PM está implicado directamente.
async function supervisionNote(pmId: string, assigneeIds: string[], reviewerIds: string[]) {
  if (assigneeIds.includes(pmId) || reviewerIds.includes(pmId)) return null;
  const users = await prisma.user.findMany({ where: { id: { in: [...assigneeIds, ...reviewerIds] } }, select: { id: true, name: true } });
  const names = (ids: string[]) => ids.map((id) => users.find((u) => u.id === id)?.name).filter(Boolean).join(", ");
  const parts = [`responsable: ${names(assigneeIds) || "sin asignar"}`];
  if (reviewerIds.length) parts.push(`revisor: ${names(reviewerIds)}`);
  return { userId: pmId, note: `👀 Aviso de supervisión — ${parts.join(" · ")}` };
}
type Supervision = Awaited<ReturnType<typeof supervisionNote>>;

// Inserta la línea de supervisión antes del link final del WhatsApp.
const withSupervision = (text: string, note?: string | null) => {
  if (!note) return text;
  const i = text.lastIndexOf("\n\n🔗 ");
  return i < 0 ? `${text}\n${note}` : `${text.slice(0, i)}\n${note}${text.slice(i)}`;
};

// Toda alarma pasa por acá: queda in-app (columna Notification) Y se manda
// como Web Push a cada dispositivo suscrito del usuario asignado — así llega
// aunque no tenga la app abierta, como pidió el punto 14 del manuscrito.
// `options.projectId` es obligatorio para los tipos grupales (resuelve el
// grupo de WhatsApp); `options.mentionUserIds` permite mencionar en el grupo
// a más gente de la que recibe la notificación in-app (ej. todos los
// asignados+PM aunque el chequeo se haya disparado para uno solo de ellos).
export async function notify(
  userIds: string[],
  type: NotificationType,
  message: string,
  taskId?: string,
  url?: string,
  options?: { projectId?: string; mentionUserIds?: string[]; excludeUserId?: string | null; supervision?: Supervision }
) {
  // Regla "sin auto-notificación": quien ejecuta la acción no se avisa a sí
  // mismo por ningún canal (campana, push ni WhatsApp).
  const excluded = options?.excludeUserId;
  if (excluded) {
    userIds = userIds.filter((id) => id !== excluded);
    if (options?.mentionUserIds) options = { ...options, mentionUserIds: options.mentionUserIds.filter((id) => id !== excluded) };
  }
  if (userIds.length === 0) return;
  // Punto 4: options.projectId ya existía para resolver el grupo de WhatsApp
  // de los avisos grupales (que siempre traen taskId igual) — se reusa acá
  // para guardarlo también en la Notification cuando NO hay tarea (ej.
  // comentario en la pestaña Definición), así la campana puede armar el link.
  // Campana y push llevan la línea de supervisión; el grupo de WhatsApp, el mensaje base.
  const sup = options?.supervision;
  const messageFor = (userId: string) => (sup?.userId === userId ? `${message} · ${sup.note}` : message);
  await prisma.notification.createMany({
    data: userIds.map((userId) => ({ userId, type, message: messageFor(userId), taskId, projectId: options?.projectId })),
  });

  await Promise.all(userIds.map((userId) => sendPushToUser(userId, messageFor(userId), url)));

  if (GROUP_ALERT_TYPES.includes(type)) {
    if (!options?.projectId) return;
    const groupJid = await resolveProjectGroupJid(options.projectId);
    if (groupJid) await dispatchGroup(groupJid, type, message, options.projectId, taskId, options.mentionUserIds ?? userIds);
  }
}

// Quien está ejecutando la acción (sesión del navegador). Fuera de una
// petición (scheduler, scripts) no hay sesión y devuelve null.
async function sessionUserId() {
  try {
    return (await auth())?.user?.id ?? null;
  } catch {
    return null;
  }
}

export async function notifyAssignment(taskId: string, userIds: string[], actorId?: string | null) {
  const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId }, include: { project: { select: { name: true } } } });
  const url = `/projects/${task.projectId}/tasks/${taskId}`;
  const excluded = actorId ?? (await sessionUserId());
  await notify(userIds, "ASSIGNED", `Quedó como responsable de la tarea "${task.title}"`, taskId, url, { excludeUserId: excluded });
  // WhatsApp solo en horario laboral; fuera de horario queda para el resumen diario («N nueva(s)»).
  if (!(await isCurrentlyWorkingHour())) return;
  for (const userId of userIds) {
    if (userId !== excluded) bufferAssignmentWhatsApp(userId, { title: task.title, projectName: task.project.name, url });
  }
}

// Asignaciones juntadas por persona: la API y el bot crean un proyecto tarea por tarea, así que
// «varias de una vez» = otra asignación antes de 2 minutos. 1 → aviso con link a la tarea;
// 2 o más → un solo resumen con link a la Agenda en «Tareas Nuevas».
// ponytail: en memoria; un reinicio en esos 2 minutos pierde el aviso (queda el resumen diario).
type PendingAssignment = { title: string; projectName: string; url: string };
const ASSIGNMENT_WINDOW_MS = 2 * 60_000;
const assignmentBuffer = ((globalThis as unknown as { assignmentBuffer?: Map<string, { items: PendingAssignment[]; timer: ReturnType<typeof setTimeout> }> }).assignmentBuffer ??= new Map());

function bufferAssignmentWhatsApp(userId: string, item: PendingAssignment) {
  const entry = assignmentBuffer.get(userId);
  if (entry) clearTimeout(entry.timer);
  const items = [...(entry?.items ?? []), item];
  const timer = setTimeout(() => {
    assignmentBuffer.delete(userId);
    void flushAssignmentWhatsApp(userId, items).catch((err) => console.error("[notificaciones] no se pudo avisar la asignación por WhatsApp", err));
  }, ASSIGNMENT_WINDOW_MS);
  assignmentBuffer.set(userId, { items, timer });
}

export function assignmentWhatsAppText(items: PendingAssignment[], agendaLink: string, taskLink: string) {
  if (items.length === 1) {
    const [t] = items;
    return `🔵 *Nueva tarea*\nQuedó como responsable de "${t.title}" (${t.projectName}).\n\n🔗 ${taskLink}`;
  }
  const perProject = new Map<string, number>();
  for (const t of items) perProject.set(t.projectName, (perProject.get(t.projectName) ?? 0) + 1);
  const parts = [...perProject].map(([name, n]) => `${name} (${n})`);
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} y ${parts.at(-1)}` : parts[0];
  const projects = perProject.size === 1 ? "1 proyecto" : `${perProject.size} proyectos`;
  return `🔵 *Tareas nuevas*\nQuedó como responsable de ${items.length} tareas en ${projects}: ${list}.\n\n🔗 ${agendaLink}`;
}

async function flushAssignmentWhatsApp(userId: string, items: PendingAssignment[]) {
  // Se cerró el horario mientras se juntaban: no se manda (queda en el resumen diario).
  if (!(await isCurrentlyWorkingHour())) return;
  const text = assignmentWhatsAppText(items, absoluteUrl("/agenda?type=NEW")!, absoluteUrl(items[0].url)!);
  await dispatchDirect(userId, text, true);
}

export async function notifyBlocked(taskId: string, pmId: string) {
  const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId }, include: { assignees: true, reviewers: true } });
  const url = `/projects/${task.projectId}/tasks/${taskId}`;
  const assigneeIds = task.assignees.map((a) => a.userId);
  const involvedIds = Array.from(new Set([pmId, ...assigneeIds]));
  await notify([pmId], "BLOCKED", `La tarea "${task.title}" fue marcada como bloqueada`, taskId, url, {
    projectId: task.projectId,
    mentionUserIds: involvedIds,
    excludeUserId: await sessionUserId(),
    supervision: await supervisionNote(pmId, assigneeIds, task.reviewers.map((r) => r.userId)),
  });
}

// Devolución en revisión (ReviewOutcome.RETURNED) — a diferencia de BLOCKED,
// acá sí interesa avisar in-app/push a todos los involucrados de una, no
// solo al PM: asignados, PM y revisores de la ronda.
export async function notifyReturned(taskId: string) {
  const task = await prisma.task.findUniqueOrThrow({
    where: { id: taskId },
    include: { assignees: true, reviewers: true, project: { select: { pmId: true } } },
  });
  const url = `/projects/${task.projectId}/tasks/${taskId}`;
  const involvedIds = Array.from(
    new Set([task.project.pmId, ...task.assignees.map((a) => a.userId), ...task.reviewers.map((r) => r.userId)])
  );
  const actorId = await sessionUserId();
  await notify(involvedIds, "RETURNED", `La tarea "${task.title}" fue devuelta en revisión`, taskId, url, {
    projectId: task.projectId,
    excludeUserId: actorId,
    supervision: await supervisionNote(task.project.pmId, task.assignees.map((a) => a.userId), task.reviewers.map((r) => r.userId)),
  });
  await sendReviewWhatsApp(taskId, "returned", actorId);
}

// Prueba aprobada por el revisor o Aceptación aceptada completa por el cliente: WhatsApp al responsable.
export async function notifyReviewApproved(taskId: string) {
  await sendReviewWhatsApp(taskId, "approved", await sessionUserId());
}

// Textos de WhatsApp del ciclo de revisión (exportados para poder previsualizarlos).
export function reviewWhatsAppText(
  kind: "returned" | "approved" | "requested",
  task: { title: string; type: string; projectName: string; roundNumber: number; failedCount: number },
  link: string
) {
  const where = `"${task.title}" (${task.projectName})`;
  const acceptance = task.type === "ACCEPTANCE";
  const body =
    kind === "returned"
      ? acceptance
        ? `↩️ *El cliente devolvió características*\nEn ${where} el cliente devolvió ${task.failedCount} característica(s). Cada una necesita una respuesta antes de reenviar.`
        : `↩️ *Prueba devuelta*\n${where} volvió con ${task.failedCount} prueba(s) con errores. Cada una necesita una respuesta antes de reenviar.`
      : kind === "approved"
        ? acceptance
          ? `✅ *Entrega aceptada*\nEl cliente aceptó toda la entrega de ${where}.`
          : `✅ *Prueba aprobada*\n${where} fue aprobada en la ronda ${task.roundNumber}.`
        : task.roundNumber > 1
          ? `🔎 *Prueba corregida*\n${where} volvió a revisión (ronda ${task.roundNumber}) con las respuestas del responsable.`
          : `🔎 *Prueba por revisar*\n${where} está esperando su revisión.`;
  return `${body}\n\n🔗 ${link}`;
}

// WhatsApp directo del ciclo de revisión: devuelta / aprobada → responsables; enviada a revisión → revisores.
// Nunca a quien hizo la acción.
async function sendReviewWhatsApp(taskId: string, kind: "returned" | "approved" | "requested", actorId: string | null) {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: {
      title: true,
      type: true,
      projectId: true,
      project: { select: { name: true } },
      assignees: { select: { userId: true } },
      reviewers: { select: { userId: true } },
      reviewRounds: {
        orderBy: { roundNumber: "desc" },
        take: 2,
        select: {
          roundNumber: true,
          submittedAt: true,
          closedAt: true,
          checks: { select: { result: true, evidence: { select: { fileUrl: true, mimeType: true, isResponse: true, uploadedAt: true } } } },
        },
      },
    },
  });
  if (!task) return;
  const [round, previous] = task.reviewRounds;
  // Aceptación: el cliente no sube evidencia a la característica (la que hay es la entrega del equipo).
  const images = task.type === "QA" ? reviewImages(kind, round, previous) : [];
  const text = reviewWhatsAppText(
    kind,
    {
      title: task.title,
      type: task.type,
      projectName: task.project.name,
      roundNumber: round?.roundNumber ?? 1,
      failedCount: round?.checks.filter((c) => c.result === "FAILED").length ?? 0,
    },
    absoluteUrl(`/projects/${task.projectId}/tasks/${taskId}`)!
  );
  const ids = new Set((kind === "requested" ? task.reviewers : task.assignees).map((p) => p.userId));
  if (actorId) ids.delete(actorId);
  const extra = images.length > MAX_REVIEW_IMAGES ? `\n📷 ${images.length - MAX_REVIEW_IMAGES} imagen(es) más en la app.` : "";
  for (const id of ids) await dispatchDirect(id, text.replace(/\n\n🔗 /, `${extra}\n\n🔗 `), false, images.slice(0, MAX_REVIEW_IMAGES));
}

const MAX_REVIEW_IMAGES = 5;

type ReviewRoundImages = {
  submittedAt: Date;
  closedAt: Date | null;
  checks: { result: string | null; evidence: { fileUrl: string; mimeType: string; isResponse: boolean; uploadedAt: Date }[] }[];
};

// Imágenes que acompañan el aviso: devuelta → las del revisor en las pruebas con errores de esta ronda;
// reenviada → las de la respuesta del responsable subidas desde la devolución. Solo imágenes subidas a la app.
export function reviewImages(kind: "returned" | "approved" | "requested", round?: ReviewRoundImages, previous?: ReviewRoundImages) {
  if (!round) return [];
  const isImage = (e: { mimeType: string }) => e.mimeType.startsWith("image/");
  if (kind === "returned") {
    return round.checks
      .filter((c) => c.result === "FAILED")
      .flatMap((c) => c.evidence.filter((e) => isImage(e) && !e.isResponse && e.uploadedAt >= round.submittedAt))
      .map((e) => e.fileUrl);
  }
  if (kind === "requested" && previous?.closedAt) {
    const since = previous.closedAt;
    return round.checks.flatMap((c) => c.evidence.filter((e) => isImage(e) && e.isResponse && e.uploadedAt >= since)).map((e) => e.fileUrl);
  }
  return [];
}

// Ronda nueva enviada a revisión — a los revisores de la tarea, no al PM ni
// al asignado (que ya sabe que la envió). Antes no existía ningún aviso acá:
// un revisor solo se enteraba si entraba a mirar la tarea a mano.
export async function notifyReviewRequested(taskId: string) {
  const task = await prisma.task.findUniqueOrThrow({ where: { id: taskId }, include: { reviewers: true } });
  if (task.reviewers.length === 0) return;
  const url = `/projects/${task.projectId}/tasks/${taskId}`;
  const actorId = await sessionUserId();
  await notify(
    task.reviewers.map((r) => r.userId),
    "REVIEW_REQUESTED",
    `"${task.title}" está esperando tu revisión`,
    taskId,
    url,
    { excludeUserId: actorId }
  );
  await sendReviewWhatsApp(taskId, "requested", actorId);
}

// Comentario o respuesta del cliente en el link compartido de una Aceptación: WhatsApp a los responsables,
// con el texto completo (mismo formato que los comentarios internos).
export async function notifyClientComment(taskId: string, authorName: string, body: string) {
  const task = await prisma.task.findUnique({
    where: { id: taskId },
    select: { title: true, type: true, projectId: true, project: { select: { name: true } }, assignees: { select: { userId: true } } },
  });
  if (!task || task.type !== "ACCEPTANCE") return;
  const { text: content, images } = commentWhatsAppParts(body);
  const text = commentText("comment", `${authorName} (cliente)`, commentWhere(task.project.name, task.title), content, absoluteUrl(`/projects/${task.projectId}/tasks/${taskId}`)!);
  for (const a of task.assignees) await dispatchDirect(a.userId, text, false, images);
}

// Alguien comentó o subió un archivo desde el link compartido de la tarea
// (punto 16 confirmado con el usuario) — avisa a PM, asignados y revisores.
export async function notifyShareActivity(taskId: string, message: string) {
  const task = await prisma.task.findUniqueOrThrow({
    where: { id: taskId },
    include: { assignees: true, reviewers: true, project: { select: { pmId: true } } },
  });
  const url = `/projects/${task.projectId}/tasks/${taskId}`;
  const involvedIds = Array.from(
    new Set([task.project.pmId, ...task.assignees.map((a) => a.userId), ...task.reviewers.map((r) => r.userId)])
  );
  await notify(involvedIds, "SHARE_ACTIVITY", message, taskId, url, {
    supervision: await supervisionNote(task.project.pmId, task.assignees.map((a) => a.userId), task.reviewers.map((r) => r.userId)),
  });
}

// Mensaje directo de WhatsApp a una persona: en horario laboral sale al
// instante; fuera de horario se encola (poller de scheduler.ts), salvo
// `immediate` (urgencias), que ignora el horario.
async function dispatchDirect(userId: string, text: string, immediate = false, imageUrls?: string[], expiresAt?: Date) {
  const user = await prisma.user.findFirst({ where: { id: userId, active: true, phone: { not: null } }, select: { phone: true } });
  if (!user?.phone) {
    // Antes se cortaba en silencio (ej. alguien mencionado sin teléfono cargado/inactivo
    // nunca se enteraba, sin dejar rastro de por qué) — ahora al menos queda en
    // persistent-logs con el id, para poder revisar el perfil de esa persona.
    console.warn(`[notificaciones] no se pudo avisar a ${userId} por WhatsApp: sin teléfono cargado o usuario inactivo.`);
    return;
  }
  // ponytail: la cola solo guarda texto (WhatsAppQueueItem no tiene columna de imagen),
  // así que la foto queda como link en vez de foto real. Sumar esa columna si hace falta
  // que también llegue como foto al vaciarse la cola.
  const phone = user.phone;
  const enqueue = () => {
    const imageLinks = (imageUrls ?? []).map((u) => `\n📷 ${absoluteUrl(u)}`).join("");
    return prisma.whatsAppQueueItem.create({ data: { target: `${phone}@s.whatsapp.net`, message: `${text}${imageLinks}`, expiresAt } });
  };
  if (immediate || (await isCurrentlyWorkingHour())) {
    // Si el envío falla (ej. WhatsApp justo reconectando), el aviso no se pierde: pasa a la
    // cola, que el scheduler reintenta cada minuto hasta que sale.
    void sendDirectAlert(phone, text, imageUrls)
      .then((sent) => (sent ? undefined : enqueue()))
      .catch((err) => console.error("[notificaciones] no se pudo encolar el aviso de WhatsApp que falló", err));
  } else {
    await enqueue();
  }
}

// Para WhatsApp: las imágenes se mandan como foto real (no como texto "[imagen]") y los
// archivos quedan como link con URL completa dentro del mensaje (el texto corto que usa el
// resto de la app no necesita la URL, porque ahí ya se puede tocar el adjunto).
function commentWhatsAppParts(body: string) {
  const images: string[] = [];
  const text = splitCommentBody(body)
    .map((p) => {
      if (p.type === "text") return p.text;
      if (p.type === "image") {
        images.push(p.url);
        return "";
      }
      if (p.type === "file") return `📎 ${p.name}: ${absoluteUrl(p.url)}`;
      if (p.type === "link") return `${p.name} (${p.url})`;
      return `@${p.name}`;
    })
    .join("")
    .trim();
  return { text, images };
}

// Textos de WhatsApp de comentarios y urgentes (exportados para poder previsualizarlos).
export const commentWhere = (projectName: string, taskTitle?: string | null) =>
  taskTitle ? `en la tarea "${taskTitle}" (proyecto "${projectName}")` : `en el proyecto "${projectName}"`;

export function commentText(kind: "mention" | "comment", author: string, where: string, content: string, link: string) {
  const head = kind === "mention" ? `💬 *${author}* te mencionó ${where} y dijo:` : `💬 *${author}* comentó ${where}:`;
  return `${head}\n\n“${content}”\n\n🔗 ${link}`;
}

export const urgentText = (title: string, projectName: string, link: string) =>
  `🚨 *TAREA URGENTE*\n"${title}" (${projectName}) fue marcada como urgente. Requiere atención inmediata.\n\n🔗 ${link}`;

/**
 * Comentario interno nuevo: a los @mencionados ("te mencionó") y a quienes
 * participan de la conversación — asignados, revisores, PM y quienes ya
 * comentaron ahí ("nuevo comentario"). Nunca a quien lo escribió. Por
 * WhatsApp va el nombre de quien escribe, el mensaje completo y el link
 * directo; la campana de mensajes del header ya lista los no leídos.
 * `onlyMentionIds`: al EDITAR solo se avisa a las menciones agregadas.
 */
export async function notifyInternalComment(messageId: string, opts?: { onlyMentionIds?: string[] }) {
  const message = await prisma.internalMessage.findUnique({
    where: { id: messageId },
    include: {
      author: { select: { id: true, name: true } },
      project: { select: { id: true, name: true, pmId: true } },
      task: { select: { id: true, title: true, assignees: { select: { userId: true } }, reviewers: { select: { userId: true } } } },
    },
  });
  if (!message) return;

  const mentioned = new Set(opts?.onlyMentionIds ?? commentMentionIds(message.body));
  mentioned.delete(message.authorId);

  let participants = new Set<string>();
  if (!opts?.onlyMentionIds) {
    const priorAuthors = await prisma.internalMessage.findMany({
      where: { projectId: message.projectId, taskId: message.taskId },
      select: { authorId: true },
      distinct: ["authorId"],
    });
    participants = new Set([
      message.project.pmId,
      ...(message.task?.assignees.map((a) => a.userId) ?? []),
      ...(message.task?.reviewers.map((r) => r.userId) ?? []),
      ...priorAuthors.map((m) => m.authorId),
    ]);
    participants.delete(message.authorId);
    for (const id of mentioned) participants.delete(id);
  }

  const where = commentWhere(message.project.name, message.task?.title);
  const path = message.task ? `/projects/${message.projectId}/tasks/${message.task.id}#internal-conversation` : `/projects/${message.projectId}?view=conversation#internal-conversation`;
  const { text: content, images } = commentWhatsAppParts(message.body);
  const link = absoluteUrl(path)!;

  for (const id of mentioned) await dispatchDirect(id, commentText("mention", message.author.name, where, content, link), false, images);
  const sup = message.task
    ? await supervisionNote(message.project.pmId, message.task.assignees.map((a) => a.userId), message.task.reviewers.map((r) => r.userId))
    : null;
  for (const id of participants) {
    const text = commentText("comment", message.author.name, where, content, link);
    await dispatchDirect(id, withSupervision(text, sup?.userId === id ? sup.note : null), false, images);
  }
}

/**
 * Tarea marcada como urgente: aviso prioritario e inmediato por WhatsApp
 * (ignora el horario laboral) al PM, asignados y revisores — menos a quien
 * la marcó. No crea una Notification de la campana a propósito: la alerta
 * de urgencia no se puede descartar como leída, vive en el acceso fijo del
 * header hasta que la tarea se complete o se desmarque.
 */
export async function notifyUrgentTask(taskId: string, actorId: string | null) {
  const task = await prisma.task.findUniqueOrThrow({
    where: { id: taskId },
    include: { assignees: true, reviewers: true, project: { select: { pmId: true, name: true } } },
  });
  const path = `/projects/${task.projectId}/tasks/${taskId}`;
  const ids = new Set([task.project.pmId, ...task.assignees.map((a) => a.userId), ...task.reviewers.map((r) => r.userId)]);
  if (actorId) ids.delete(actorId);
  const text = urgentText(task.title, task.project.name, absoluteUrl(path)!);
  const sup = await supervisionNote(task.project.pmId, task.assignees.map((a) => a.userId), task.reviewers.map((r) => r.userId));
  const noteFor = (id: string) => (sup?.userId === id ? sup.note : null);
  const push = `🚨 Tarea urgente: "${task.title}"`;
  await Promise.all([...ids].map((id) => sendPushToUser(id, noteFor(id) ? `${push} · ${noteFor(id)}` : push, path, true)));
  for (const id of ids) await dispatchDirect(id, withSupervision(text, noteFor(id)), true);
}

// Texto del aviso de credencial compartida (exportado para poder previsualizarlo). Nunca lleva la contraseña.
export const credentialSharedText = (author: string, name: string, projectName: string, link: string) =>
  `🔐 *${author}* compartió con usted la contraseña "${name}" del proyecto "${projectName}".\nPor seguridad, la clave no viaja en este mensaje: se ve en la app.\n\n🔗 ${link}`;

/**
 * Credencial compartida: aviso en la campana (enlaza a la credencial), push y WhatsApp individual
 * (respeta el horario laboral; fuera de él queda en la cola) a `userIds` — nunca a quien la compartió
 * ni a un grupo. El mensaje dice que se compartió y trae el enlace; la contraseña jamás va en el aviso.
 */
export async function notifyCredentialShared(credentialId: string, userIds: string[], actorId: string | null) {
  const ids = [...new Set(userIds)].filter((id) => id !== actorId);
  if (ids.length === 0) return;
  const credential = await prisma.credential.findUnique({
    where: { id: credentialId },
    select: { name: true, projectId: true, project: { select: { name: true } }, createdBy: { select: { name: true } } },
  });
  if (!credential) return;
  const author = (actorId ? (await prisma.user.findUnique({ where: { id: actorId }, select: { name: true } }))?.name : null) ?? credential.createdBy?.name ?? "Alguien";
  const path = `/credentials/${credentialId}`;
  const inApp = `${author} compartió la contraseña "${credential.name}" (${credential.project.name}).`;
  await prisma.notification.createMany({
    data: ids.map((userId) => ({ userId, type: "CREDENTIAL_SHARED" as const, message: inApp, projectId: credential.projectId, credentialId })),
  });
  await Promise.all(ids.map((id) => sendPushToUser(id, `🔐 ${inApp}`, path)));
  const text = credentialSharedText(author, credential.name, credential.project.name, absoluteUrl(path)!);
  for (const id of ids) await dispatchDirect(id, text);
}

// ponytail: sin cron real todavía — se recalcula al cargar el layout
// protegido (barato: solo tareas del usuario logueado) y evita duplicar
// alertas ya creadas para la misma tarea/tipo mientras sigan sin leer.
const DEADLINE_WARNING_DAYS = 2;
// Mismo umbral (2 días) acordado con el usuario para la alerta de "debería
// estar en curso pero no se ha iniciado": suave (LATE_START) hasta 2 días de
// calendario, grave (LATE_START_CRITICAL, va al grupo) de ahí en más.
const LATE_START_CRITICAL_AFTER_DAYS = 2;

export async function checkDeadlineAlerts(userId: string) {
  const tasks = await prisma.task.findMany({
    where: {
      status: { not: "COMPLETED" },
      assignees: { some: { userId } },
      project: LIVE_PROJECT_WHERE,
    },
    include: { project: { select: { pmId: true } }, assignees: true },
  });

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const warningThreshold = new Date(today);
  warningThreshold.setDate(warningThreshold.getDate() + DEADLINE_WARNING_DAYS);
  // Una alerta de agenda es un estado diario, no un evento por cada render
  // del layout. Aunque el usuario marque la campana como leída, no se vuelve
  // a crear ni reenviar hasta el siguiente día laboral.
  const notifiedSince = today;

  for (const task of tasks) {
    const plannedEnd = new Date(task.plannedEnd);
    plannedEnd.setHours(0, 0, 0, 0);
    const plannedStart = new Date(task.plannedStart);
    plannedStart.setHours(0, 0, 0, 0);
    const url = `/projects/${task.projectId}/tasks/${task.id}`;

    const type = plannedEnd < today ? "OVERDUE" : plannedEnd <= warningThreshold ? "DEADLINE_APPROACHING" : null;
    if (type) {
      const alreadyNotified = await prisma.notification.findFirst({
        where: { userId, taskId: task.id, type, createdAt: { gte: notifiedSince } },
      });
      if (!alreadyNotified) {
        const message =
          type === "OVERDUE"
            ? `"${task.title}" está vencida (debía terminar el ${plannedEnd.toLocaleDateString("es-CO", { timeZone: "UTC" })}).`
            : `"${task.title}" vence el ${plannedEnd.toLocaleDateString("es-CO", { timeZone: "UTC" })}.`;

        if (type === "OVERDUE") {
          const involvedIds = Array.from(new Set([userId, task.project.pmId, ...task.assignees.map((a) => a.userId)]));
          await notify([userId], type, message, task.id, url, { projectId: task.projectId, mentionUserIds: involvedIds });
        } else {
          await notify([userId], type, message, task.id, url);
        }
      }
    }

    // Debería estar en curso (plannedStart ya pasó) pero sigue NOT_STARTED —
    // solo mientras plannedEnd no haya pasado todavía; si ya pasó, el aviso
    // de OVERDUE de arriba ya cubre el caso sin duplicar alerta.
    if (task.status === "NOT_STARTED" && plannedStart <= today && today <= plannedEnd) {
      const daysLate = Math.round((today.getTime() - plannedStart.getTime()) / 86400000);
      const lateType: NotificationType = daysLate > LATE_START_CRITICAL_AFTER_DAYS ? "LATE_START_CRITICAL" : "LATE_START";

      const alreadyNotifiedLate = await prisma.notification.findFirst({
        where: { userId, taskId: task.id, type: lateType, createdAt: { gte: notifiedSince } },
      });
      if (!alreadyNotifiedLate) {
        const lateMessage =
          lateType === "LATE_START_CRITICAL"
            ? `"${task.title}" debía iniciar el ${plannedStart.toLocaleDateString("es-CO", { timeZone: "UTC" })} y sigue sin arrancar.`
            : `"${task.title}" debía iniciar el ${plannedStart.toLocaleDateString("es-CO", { timeZone: "UTC" })} y todavía no arranca.`;

        if (lateType === "LATE_START_CRITICAL") {
          const involvedIds = Array.from(new Set([userId, task.project.pmId, ...task.assignees.map((a) => a.userId)]));
          await notify([userId], lateType, lateMessage, task.id, url, { projectId: task.projectId, mentionUserIds: involvedIds });
        } else {
          await notify([userId], lateType, lateMessage, task.id, url);
        }
      }
    }
  }
}

// Resumen diario por WhatsApp (reemplaza el aviso individual evento por
// evento) — un solo mensaje a la hora configurada, con conteos en vez de tarea
// por tarea. Mismos números
// que ve la persona en los tiles de /agenda (ver agendaSummary.ts).
export function meetingReminderText(title: string, time: string, meetingUrl: string) {
  return `📅 *Recordatorio de reunión*\n"${title}"\n🕐 ${time}\n\n🔗 ${meetingUrl}`;
}

export async function notifyMeetingReminder(task: { id: string; title: string; projectId: string; meetingUrl: string; meetingAt: Date }, userIds: string[], time: string) {
  await notify(userIds, "MEETING_REMINDER", `Reunión "${task.title}" — ${time}`, task.id, `/projects/${task.projectId}/tasks/${task.id}`);
  const text = meetingReminderText(task.title, time, task.meetingUrl);
  // Si no sale ahora y queda en cola, vence al empezar la reunión: después ya no sirve.
  for (const userId of userIds) await dispatchDirect(userId, text, true, undefined, task.meetingAt);
}

const MEETING_HOUR_FORMAT = new Intl.DateTimeFormat("es-CO", { timeZone: "America/Bogota", hour: "numeric", minute: "2-digit", hour12: true });

async function todaysMeetingLines(userId: string) {
  const today = localDateKey(new Date());
  const from = new Date(Date.now() - 24 * 3600_000);
  const to = new Date(Date.now() + 48 * 3600_000);
  const tasks = await prisma.task.findMany({
    where: {
      meetingUrl: { not: null },
      meetingAt: { gte: from, lte: to },
      project: { hidden: false, ...LIVE_PROJECT_WHERE },
      OR: [{ assignees: { some: { userId } } }, { reviewers: { some: { userId } } }, { project: { pmId: userId } }],
    },
    select: { title: true, meetingAt: true },
    orderBy: { meetingAt: "asc" },
  });
  return tasks.filter((t) => localDateKey(t.meetingAt!) === today).map((t) => `• ${MEETING_HOUR_FORMAT.format(t.meetingAt!)} — ${t.title}`);
}

export async function buildDailyDigestText(userId: string, name: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { role: true } });
  const [counts, special, managedProjects, meetings] = await Promise.all([
    getAgendaCounts(userId),
    getHeaderAlertTasks({ id: userId, role: user.role }),
    // Una fila por proyecto principal con sus subproyectos sumados (misma regla que «Mis proyectos» de Agenda).
    (user.role === "ADMIN" ? getProjectsSummary(undefined, { id: userId, role: user.role }) : getPmProjectsSummary(userId, undefined, { withSubprojects: true })).then(groupPmSummaries),
    todaysMeetingLines(userId),
  ]);
  const firstName = name.split(" ")[0];
  // Nada pendiente propio ni proyectos que administrar: no se manda un resumen lleno de ceros.
  // Alertas del encabezado (urgentes, devueltas, por revisar): solo se agregan si hay alguna, para
  // no llenar el mensaje de ceros.
  const extra = [
    special.urgent.length > 0 ? `• ${special.urgent.length} urgente(s)` : null,
    special.returned.length > 0 ? `• ${special.returned.length} devuelta(s)` : null,
    special.pendingReviews.length > 0 ? `• ${special.pendingReviews.length} por revisar` : null,
  ].filter((l): l is string => l !== null);
  if (managedProjects.length === 0 && extra.length === 0 && meetings.length === 0 && Object.values(counts).every((n) => n === 0)) return null;

  // Mismo orden de importancia que en /agenda y /projects: inicio retrasado
  // (todavía se puede evitar el daño) → por vencer → final retrasado (ya es
  // tarde) → bloqueada.
  const lines = [
    `👋 *¡Buenos días, ${firstName}!*`,
    "",
    "📋 *Tu agenda de hoy:*",
    `• ${counts.lateStart} con inicio retrasado`,
    `• ${counts.warning} por vencer`,
    `• ${counts.overdue} con final retrasado`,
    `• ${counts.blocked} bloqueada(s)`,
    `• ${counts.unopened} nueva(s)`,
    ...extra,
  ];

  if (meetings.length > 0) lines.push("", "📅 *Reuniones de hoy:*", ...meetings);

  if (managedProjects.length > 0) {
    lines.push("", user.role === "ADMIN" ? "📁 *Resumen de todos los proyectos:*" : "📁 *Tus proyectos administrados:*");
    for (const p of managedProjects) lines.push(...projectDigestLines(p));
  }

  lines.push("", `🔗 ${absoluteUrl("/agenda")}`);
  return lines.join("\n");
}

// Bloque de un proyecto del resumen diario. Lo usan el diario y el resumen de un solo proyecto
// (buildProjectSummaryText), para que los dos mensajes tengan siempre el mismo formato.
function projectDigestLines(p: PmProjectSummary) {
    const flags = [
      // Preventivo primero (todavía a tiempo de evitarlo) — solo le llega a
      // quien administra el proyecto, por eso vive acá y no en el conteo
      // personal de arriba.
      p.startingSoonCount > 0 ? `🔜 ${p.startingSoonCount} empiezan pronto` : null,
      p.lateStartCount > 0 ? `⏰ ${p.lateStartCount} inicio retrasado` : null,
      p.overdueCount > 0 ? `⌛ ${p.overdueCount} final retrasado` : null,
      p.blockedCount > 0 ? `🔒 ${p.blockedCount} bloqueada(s)` : null,
    ].filter((f): f is string => f !== null);
    const progress = contributionPct(p);
    return [
      "",
      `• *${p.name}*`,
      // Estado único primero (mismo badge que en la app): con fecha de cierre, el cronograma.
      `  ↳ _Estado_ · ${statusWaText(p.health, p.scheduleVarianceDays)}`,
      `  ↳ _Avance_`,
      `      ${progressBar(progress)} ${progress}%`,
      `  ↳ _Completadas_ · ${p.completed}/${p.total}`,
      // Sin alertas: una sola línea. Con alertas: el título solo y cada
      // alerta en su propia fila debajo (se lee de un vistazo, en vez de una
      // lista larga separada por comas que se parte mal en el celular).
      ...(flags.length === 0 ? [`  ↳ _Alertas_ · sin alertas`] : [`  ↳ _Alertas_`, ...flags.map((f) => `      ${f}`)]),
    ];
}

// Resumen de UN proyecto con el mismo bloque del resumen diario y el link al proyecto (el bot lo
// envía por WhatsApp a una persona o al grupo). null si el proyecto no existe o esta persona no lo ve.
export async function buildProjectSummaryText(projectId: string, viewer: Actor) {
  const [p] = await getProjectsSummary(undefined, viewer, { projectId });
  if (!p) return null;
  return ["📁 *Resumen del proyecto:*", ...projectDigestLines(p), "", `🔗 ${absoluteUrl(`/projects/${p.id}`)}`].join("\n");
}

// Ventana en la que se sigue intentando entregar el resumen tras su hora
// configurada: cubre un minuto saltado del poller, un reinicio o una
// desconexión corta de WhatsApp (se reintenta cada minuto), sin convertirlo
// en un "ponerse al día" de horas después.
const DIGEST_GRACE_MINUTES = 60;
// Minutos tras la hora configurada a partir de los cuales, si todavía hay
// personas sin resumen, se avisa al administrador (una sola vez por horario).
const DIGEST_REPORT_AFTER_MINUTES = 10;
// ponytail: en memoria — un reinicio del servidor dentro de la misma ventana
// puede repetir el aviso al admin una vez; persistir en DB si molesta.
const digestReported = new Set<string>();

async function reportDigestFailures(failures: { name: string; reason: string }[]) {
  const admins = await prisma.user.findMany({ where: { role: "ADMIN", active: true }, select: { id: true, phone: true } });
  const list = failures.map((f) => `• ${f.name} — ${f.reason}`).join("\n");
  const message = `⚠️ El resumen diario no llegó a ${failures.length} persona(s):\n${list}`;
  await prisma.notification.createMany({ data: admins.map((a) => ({ userId: a.id, type: "SYSTEM" as const, message })) });
  for (const admin of admins) if (admin.phone) await sendDirectAlert(admin.phone, `*Reporte del resumen diario*\n${message}`);
}

// Ventana de envío compartida por los resúmenes: desde la hora configurada del resumen diario hasta
// DIGEST_GRACE_MINUTES después, solo en horario laboral. Devuelve false fuera de ella.
async function inDigestWindow(now: Date) {
  const { workHoursStart, workHoursEnd, dailyDigestHour, dailyDigestMinute } = await getWhatsAppSettings();
  if (!(await isWorkingMoment(now, await getAppCountryCode(), workHoursStart, workHoursEnd))) return false;
  const local = localParts(now);
  const elapsed = local.hour * 60 + local.minute - (dailyDigestHour * 60 + dailyDigestMinute);
  return elapsed >= 0 && elapsed < DIGEST_GRACE_MINUTES;
}

// ¿Sigue vigente la alerta? Una tarea que ya se completó, se desbloqueó, se corrigió o arrancó
// deja de ser noticia para cuando sale el resumen.
function groupAlertStillValid(type: string, status: TaskStatus | undefined) {
  if (!status || status === "COMPLETED") return false;
  if (type === "BLOCKED") return status === "BLOCKED";
  if (type === "RETURNED") return status === "RETURNED";
  if (type === "LATE_START_CRITICAL") return status === "NOT_STARTED";
  // Una tarea devuelta ya sale en «Devueltas»: no se repite en «Vencidas».
  if (type === "OVERDUE") return status !== "RETURNED";
  return true;
}

type GroupAlertEntry = { message: string; taskId: string | null; projectId: string; type: string; userIds: Set<string> };

// Sangría con espacios "em" (U+2003): WhatsApp recorta los espacios normales al inicio de la línea y no
// dibuja tabuladores, pero respeta estos.
const IND = "\u2003\u2003";

const MONTHS_ES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
// "18/9/2026" (así las escribe toLocaleDateString("es-CO") en los avisos) → "18 sep": en el mensaje de
// grupo solo importan día y mes, con el mes en letras.
export const shortDates = (text: string) =>
  text.replace(/\b(\d{1,2})\/(\d{1,2})\/\d{4}\b/g, (m, d, mo) => (+mo >= 1 && +mo <= 12 ? `${+d} ${MONTHS_ES[+mo - 1]}` : m));

// Solo el nombre de la tarea (va entre comillas al inicio del aviso), en texto normal; si el aviso
// no trae nombre entre comillas, el aviso completo.
const taskTitle = (text: string) => {
  const m = text.match(/^"([^"]+)"/);
  return m ? m[1] : shortDates(text);
};

// Arma el texto del mensaje único, corto: por proyecto (con UN link al proyecto), dentro de cada uno sus
// alertas por tipo (de más a menos grave) con solo el nombre de cada tarea, y al final del proyecto las
// personas a mencionar, sin repetir — así cada quien ve solo lo suyo.
// Función pura (sin base ni WhatsApp) para poder verificarla en scripts/verify-group-alert-digest.ts.
export function buildGroupAlertText(
  byProject: Map<string, Map<string, GroupAlertEntry>>,
  projectName: Map<string, string>,
  phoneOf: Map<string, string>,
  scheduleOf: Map<string, number | null> = new Map()
) {
  const total = [...byProject.values()].reduce((n, entries) => n + entries.size, 0);
  const lines = [`🔔 *ALERTAS PENDIENTES* (${total})`];
  const mentioned = new Set<string>();
  for (const [projectId, entries] of byProject) {
    const all = [...entries.values()];
    lines.push("", `📁 *${(projectName.get(projectId) ?? "Proyecto").toLocaleUpperCase("es-CO")}*`, `🔗 ${absoluteUrl(`/projects/${projectId}`)}`);
    const days = scheduleOf.get(projectId) ?? null;
    if (days !== null) lines.push(`⏳ Estado · ${statusWaText("ok", days)}`);
    const people = new Set<string>();
    for (const { type, title } of GROUP_SECTIONS) {
      const ofType = all.filter((e) => e.type === type);
      if (ofType.length === 0) continue;
      lines.push(`${title} (${ofType.length})`);
      for (const e of ofType) {
        e.userIds.forEach((id) => phoneOf.has(id) && people.add(id));
        lines.push(`${IND}• ${taskTitle(e.message)}`);
      }
    }
    people.forEach((id) => mentioned.add(id));
    if (people.size) lines.push(`👤 ${[...people].map((id) => `@${phoneOf.get(id)}`).join(" ")}`);
  }
  return { text: lines.join("\n"), mentionedIds: [...mentioned] };
}

let groupDigestRunning = false;
// Día (local) en que ya se calcularon las alertas de vencidas de todo el equipo antes del envío al grupo.
let deadlineSweepDay: string | null = null;

// Antes del envío al grupo se calculan las alertas de agenda de TODAS las personas activas, así el
// mensaje sale completo aunque alguien no haya abierto la app. checkDeadlineAlerts no repite lo ya
// avisado hoy, así que correrlo de nuevo tras un reinicio no duplica nada.
async function sweepDeadlineAlerts(todayKey: string) {
  if (deadlineSweepDay === todayKey) return;
  const users = await prisma.user.findMany({ where: { active: true, deletedAt: null }, select: { id: true } });
  for (const u of users) await checkDeadlineAlerts(u.id);
  deadlineSweepDay = todayKey;
}

// Grupos que ya recibieron su mensaje hoy. Solo cuentan los ítems realmente enviados: los obsoletos se
// borran (no se marcan), para no confundirlos con un envío.
async function groupsSentToday(now: Date) {
  const todayKey = localDateKey(now);
  const recent = await prisma.groupAlertItem.findMany({
    where: { sentAt: { gte: new Date(now.getTime() - 36 * 3600_000) } },
    select: { groupJid: true, sentAt: true },
  });
  return new Set(recent.filter((i) => localDateKey(i.sentAt!) === todayKey).map((i) => i.groupJid));
}

// Un solo mensaje por grupo de WhatsApp y por día con todas las alertas graves acumuladas, ordenadas
// por proyecto y por tipo, mencionando a las personas de cada una. Llamado desde el poller
// (scheduler.ts); lo que no se pueda enviar (WhatsApp caído) se reintenta cada minuto dentro de
// la ventana. Cada alerta repetida (mismo tipo y tarea) se junta en una sola línea. Lo que entra a la
// cola después del envío del día espera al de mañana (antes salía un segundo mensaje con lo nuevo).
export async function dispatchGroupAlertDigest() {
  if (groupDigestRunning) return;
  groupDigestRunning = true;
  try {
    const now = new Date();
    if (!(await inDigestWindow(now))) return;
    await sweepDeadlineAlerts(localDateKey(now));
    const alreadySent = await groupsSentToday(now);
    const items = (await prisma.groupAlertItem.findMany({ where: { sentAt: null }, orderBy: { createdAt: "asc" } })).filter(
      (i) => !alreadySent.has(i.groupJid)
    );
    if (items.length === 0) return;

    const [tasks, projects] = await Promise.all([
      prisma.task.findMany({ where: { id: { in: items.flatMap((i) => (i.taskId ? [i.taskId] : [])) } }, select: { id: true, status: true } }),
      // Solo proyectos del flujo normal: lo que quedó en cola de un proyecto que después se archivó o eliminó se descarta.
      prisma.project.findMany({ where: { id: { in: items.map((i) => i.projectId) }, ...LIVE_PROJECT_WHERE }, select: { id: true, name: true } }),
    ]);
    const statusOf = new Map(tasks.map((t) => [t.id, t.status]));
    const projectName = new Map(projects.map((p) => [p.id, p.name]));
    const live = items.filter((i) => projectName.has(i.projectId) && (!i.taskId || groupAlertStillValid(i.type, statusOf.get(i.taskId))));
    const liveIds = new Set(live.map((i) => i.id));
    const obsoleteIds = items.filter((i) => !liveIds.has(i.id)).map((i) => i.id);
    if (obsoleteIds.length) await prisma.groupAlertItem.deleteMany({ where: { id: { in: obsoleteIds } } });

    const users = await prisma.user.findMany({
      where: { id: { in: live.flatMap((i) => i.mentionUserIds.split(",").filter(Boolean)) }, phone: { not: null } },
      select: { id: true, phone: true },
    });
    const phoneOf = new Map(users.map((u) => [u.id, u.phone!]));

    const byGroup = new Map<string, typeof live>();
    for (const item of live) byGroup.set(item.groupJid, [...(byGroup.get(item.groupJid) ?? []), item]);

    for (const [groupJid, groupItems] of byGroup) {
      const byProject = new Map<string, Map<string, GroupAlertEntry>>();
      for (const item of groupItems) {
        const entries = byProject.get(item.projectId) ?? new Map();
        const key = `${item.type}|${item.taskId ?? item.message}`;
        const entry = entries.get(key) ?? { message: item.message, taskId: item.taskId, projectId: item.projectId, type: item.type, userIds: new Set<string>() };
        for (const id of item.mentionUserIds.split(",").filter(Boolean)) entry.userIds.add(id);
        entries.set(key, entry);
        byProject.set(item.projectId, entries);
      }

      const scheduleOf = new Map(
        await Promise.all([...byProject.keys()].map(async (id) => [id, (await getProjectForecast(id)).varianceDays] as const))
      );
      const { text, mentionedIds } = buildGroupAlertText(byProject, projectName, phoneOf, scheduleOf);
      const sent = await sendGroupAlert(groupJid, text, mentionedIds, undefined, true);
      if (sent) await prisma.groupAlertItem.updateMany({ where: { id: { in: groupItems.map((i) => i.id) } }, data: { sentAt: new Date() } });
    }
  } finally {
    groupDigestRunning = false;
  }
}

// Llamado desde el poller de scheduler.ts (cada 60s). Cada horario se entrega
// una vez por usuario y día; si se cambia la hora, el nuevo horario genera un
// segundo resumen para ese mismo día. Va a TODOS los usuarios activos: quien
// no se pueda alcanzar (sin teléfono, WhatsApp caído, error de envío) queda
// en el reporte al administrador. Secuencial (no Promise.all) para no
// ráfaguear el socket de WhatsApp.
// Con la pausa entre mensajes una vuelta tarda minutos y el poller la llama cada minuto: sin esta
// marca dos vueltas mandarían el mismo resumen dos veces.
let dailyDigestRunning = false;
export async function dispatchDailyDigests() {
  if (dailyDigestRunning) return;
  dailyDigestRunning = true;
  try {
    await runDailyDigests();
  } finally {
    dailyDigestRunning = false;
  }
}

async function runDailyDigests() {
  const { workHoursStart, workHoursEnd, dailyDigestHour, dailyDigestMinute } = await getWhatsAppSettings();
  const countryCode = await getAppCountryCode();
  const now = new Date();
  if (!(await isWorkingMoment(now, countryCode, workHoursStart, workHoursEnd))) return;
  const localNow = localParts(now);
  const elapsed = localNow.hour * 60 + localNow.minute - (dailyDigestHour * 60 + dailyDigestMinute);
  if (elapsed < 0 || elapsed >= DIGEST_GRACE_MINUTES) return;

  const todayKey = localDateKey(now);
  const scheduleKey = `${todayKey}|${String(dailyDigestHour).padStart(2, "0")}:${String(dailyDigestMinute).padStart(2, "0")}`;
  const users = await prisma.user.findMany({
    where: { active: true },
    select: { id: true, name: true, phone: true, lastDigestSentAt: true, lastDigestScheduleKey: true },
  });

  const failures: { name: string; reason: string }[] = [];
  let digestsSent = 0;
  for (const user of users) {
    if (user.lastDigestScheduleKey === scheduleKey) continue;
    // Compatibilidad con los resúmenes enviados antes de guardar su horario:
    // históricamente siempre salían a la apertura, así que no se duplica uno
    // ya enviado hoy al instalar esta mejora.
    if (!user.lastDigestScheduleKey && dailyDigestHour === workHoursStart && dailyDigestMinute === 0 && user.lastDigestSentAt && localDateKey(user.lastDigestSentAt) === todayKey) continue;
    if (!user.phone) {
      failures.push({ name: user.name, reason: "no tiene teléfono de WhatsApp registrado" });
      continue;
    }
    const text = await buildDailyDigestText(user.id, user.name);
    if (!text) {
      // Se marca como atendido para no recalcularlo cada minuto de la ventana.
      await prisma.user.update({ where: { id: user.id }, data: { lastDigestScheduleKey: scheduleKey } });
      continue;
    }
    const sent = await sendDirectAlert(user.phone, text);
    if (sent) digestsSent++;
    if (sent) await prisma.user.update({ where: { id: user.id }, data: { lastDigestSentAt: now, lastDigestScheduleKey: scheduleKey } });
    else failures.push({ name: user.name, reason: await whatsAppFailureReason() });
  }

  if (digestsSent > 0 || failures.length > 0) {
    console.log(`[resumen-diario] horario ${scheduleKey}: enviados ${digestsSent}, fallidos ${failures.length}${failures.length ? ` (${failures.map((f) => f.reason).join("; ")})` : ""}, WhatsApp ${getWhatsAppStatus().status}`);
  }
  if (failures.length > 0 && elapsed >= DIGEST_REPORT_AFTER_MINUTES && !digestReported.has(scheduleKey)) {
    digestReported.add(scheduleKey);
    await reportDigestFailures(failures);
  }
}

/**
 * Resumen diario disparado a mano (ej. desde el chat, solo admin): a todo el
 * equipo activo o a una persona. No toca las marcas del envío programado.
 * Devuelve quién no lo recibió y por qué.
 */
export async function sendDailyDigestNow(userId?: string, urgent = false) {
  const users = await prisma.user.findMany({ where: { active: true, ...(userId ? { id: userId } : {}) }, select: { id: true, name: true, phone: true } });
  let sent = 0;
  const failures: { name: string; reason: string }[] = [];
  for (const user of users) {
    if (!user.phone) {
      failures.push({ name: user.name, reason: "no tiene teléfono de WhatsApp registrado" });
      continue;
    }
    const text = await buildDailyDigestText(user.id, user.name);
    if (!text) {
      failures.push({ name: user.name, reason: "no tiene nada pendiente hoy" });
      continue;
    }
    if (await sendDirectAlert(user.phone, text, undefined, urgent)) sent++;
    else failures.push({ name: user.name, reason: await whatsAppFailureReason() });
  }
  return { sent, failures };
}
