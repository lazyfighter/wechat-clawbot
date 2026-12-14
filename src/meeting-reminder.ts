/**
 * 会议提醒:开始前 5 分钟通过微信发一条提示,带上会议主题、时间、会议号、
 * 入会链接和地点。
 *
 * 为什么需要它:会议最终落在 Mac 的「提醒事项」里(wbrem),到点只会在手机上
 * 弹一条系统通知,微信里什么都没有。这里不改动那条提醒,只额外在微信上补
 * 一条提前 5 分钟的提示。
 *
 * 两条入口:
 * - 转发进来的会议邀请文本(腾讯会议、飞书、钉钉……只要带「会议主题」和
 *   「会议时间」)。InboundRouter 在消息进入模型之前自动解析并排好,不依赖
 *   模型记不记得。
 * - 聊天里口头说的会议。提示规则 G5 第 8 条要求模型在记进 Mac 提醒事项之后调用
 *   `meeting_reminder` 工具。
 *
 * 定时用的是宿主(dsh-schedule)的任务表:它跟着会话走、重启后还在,到点会
 * 把提醒内容注入会话,由 bot 按规则 G5 发到微信。同一场会议(同一个开始
 * 时刻)只排一次。
 */
import type { Context } from "@deepseek-ai/cordis";
import { defineTool } from "@deepseek-ai/dsh-tools";

import { logger } from "./ilink/util/logger.js";
import { zonedDate, zonedStamp, zonedWeekday } from "./localtime.js";
import type { HostSchedule } from "./schedule-migrate.js";

/** 提前量,按用户要求固定 5 分钟。 */
export const MEETING_LEAD_MINUTES = 5;

/** 工具名,提示规则 G5 第 8 条按这个名字调用。 */
export const MEETING_TOOL = "meeting_reminder";

/** 一场会议。`start`/`end` 是绝对时刻;`details` 是原样保留的附加信息行。 */
export type Meeting = {
  title: string;
  start: Date;
  end?: Date;
  /** 会议号、入会链接、地点、议程……每行一条,原样发给机主。 */
  details: string[];
};

/** 宿主定时任务的标题前缀,方便在 schedule_list 里认出是会议提醒。 */
const TASK_PREFIX = "会议提醒：";

const TITLE_LINE = /会议主题\s*[:：]\s*([^\r\n]+)/;
const TIME_LINE = /会议时间\s*[:：]\s*(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})\s+(\d{1,2})[:：](\d{2})(?:\s*[-–—~～至到]\s*(\d{1,2})[:：](\d{2}))?/;
const NUMBER_LINE = /(?:#?腾讯会议|会议号|会议\s*ID|会议)\s*[:：]\s*(\d[\d -]{5,})/;
const PLACE_LINE = /(?:会议地点|地点)\s*[:：]\s*([^\r\n]+)/;
const AGENDA_LINE = /(?:会议议题|议题|议程|会议内容)\s*[:：]\s*([^\r\n]+)/;
const LINK = /https?:\/\/[^\s"'<>（）()]*meeting\.tencent\.com[^\s"'<>（）()]*/;

function validDate(y: number, m: number, d: number, h: number, mi: number): Date | undefined {
  if (m < 1 || m > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return undefined;
  const at = new Date(y, m - 1, d, h, mi, 0, 0);
  const same = at.getFullYear() === y && at.getMonth() === m - 1 && at.getDate() === d
    && at.getHours() === h && at.getMinutes() === mi;
  return same ? at : undefined;
}

/** `2026-12-11 16:30` / `2026/12/11 16:30` / `2026-12-11T16:30`,本地时间。 */
export function parseLocalDateTime(text: string): Date | undefined {
  const m = /^\s*(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::\d{2})?\s*$/.exec(text);
  if (m === null) return undefined;
  return validDate(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
}

/**
 * 从一条转发的会议邀请里认出会议。只有同时有「会议主题」和「会议时间」才算:
 * 闲聊里提到「会议」不会误触发。
 */
export function parseMeetingInvite(text: string): Meeting | undefined {
  const title = TITLE_LINE.exec(text)?.[1]?.trim();
  const time = TIME_LINE.exec(text);
  if (title === undefined || title === "" || time === null) return undefined;
  const start = validDate(Number(time[1]), Number(time[2]), Number(time[3]), Number(time[4]), Number(time[5]));
  if (start === undefined) return undefined;
  const end = time[6] === undefined
    ? undefined
    : validDate(Number(time[1]), Number(time[2]), Number(time[3]), Number(time[6]), Number(time[7]));
  const details: string[] = [];
  const number = NUMBER_LINE.exec(text)?.[1]?.trim().replace(/[- ]+$/, "");
  if (number !== undefined && number !== "") details.push(`会议号：${number}`);
  const link = LINK.exec(text)?.[0]?.replace(/\\\//g, "/");
  if (link !== undefined) details.push(`入会链接：${link}`);
  const place = PLACE_LINE.exec(text)?.[1]?.trim();
  if (place !== undefined && place !== "") details.push(`地点：${place}`);
  const agenda = AGENDA_LINE.exec(text)?.[1]?.trim();
  if (agenda !== undefined && agenda !== "") details.push(`议题：${agenda}`);
  return {
    title,
    start,
    ...(end !== undefined && end.getTime() > start.getTime() ? { end } : {}),
    details,
  };
}

function clock(at: Date): string {
  return zonedStamp(at).slice(6);
}

function dayStamp(at: Date): string {
  const date = zonedDate(at);
  return `${date} ${zonedWeekday(date)}`;
}

function spanOf(meeting: Meeting): string {
  return meeting.end === undefined ? clock(meeting.start) : `${clock(meeting.start)}–${clock(meeting.end)}`;
}

/**
 * 到点注入会话的那段提醒内容。bot 按规则 G5 把它发到微信,所以这里写成人话,
 * 不再解释机制。
 */
export function reminderPrompt(meeting: Meeting, minutesBefore: number): string {
  const head = minutesBefore > 0
    ? `提醒：还有 ${minutesBefore} 分钟开始「${meeting.title}」（${spanOf(meeting)}）。`
    : `提醒：马上开始「${meeting.title}」（${spanOf(meeting)}）。`;
  return [head, ...meeting.details].join("\n");
}

export type MeetingOutcome =
  | { ok: true; scheduledAt: Date; already: boolean; summary: string }
  | { ok: false; summary: string };

export type MeetingReminderDeps = {
  /** 宿主的定时任务服务;插件启动早期可能还没有,调用时再取。 */
  getSchedule: () => HostSchedule | undefined;
  /** 提醒挂到哪个会话:微信会话,到点由宿主把它唤醒。 */
  sessionId: () => string;
  now?: () => Date;
};

export class MeetingReminder {
  private readonly now: () => Date;

  constructor(private readonly deps: MeetingReminderDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** 排一条提前 5 分钟的微信提醒。同一开始时刻只排一次。 */
  async schedule(meeting: Meeting): Promise<MeetingOutcome> {
    const schedule = this.deps.getSchedule();
    if (schedule === undefined) {
      return { ok: false, summary: "宿主的定时服务还没就绪,这次没设成微信提醒。" };
    }
    const now = this.now();
    if (meeting.start.getTime() <= now.getTime() + 30_000) {
      return { ok: false, summary: "这场会议已经开始(或马上开始),来不及提前 5 分钟提醒了。" };
    }
    // 已经在 5 分钟以内:尽快提醒(给宿主留出排队时间),内容里的分钟数按实际剩余时间写。
    const wanted = meeting.start.getTime() - MEETING_LEAD_MINUTES * 60_000;
    const late = wanted <= now.getTime() + 5_000;
    const at = late ? new Date(now.getTime() + 15_000) : new Date(wanted);
    const sessionId = this.deps.sessionId();

    try {
      const tasks = await schedule.listSessionTasks(sessionId);
      const duplicate = tasks.find((task) => Math.abs(Date.parse(task.scheduledAt) - at.getTime()) < 60_000
        && task.prompt.includes("开始「"));
      if (duplicate !== undefined) {
        return {
          ok: true,
          scheduledAt: new Date(duplicate.scheduledAt),
          already: true,
          summary: `这场会议的微信提醒已经设过了（${dayStamp(new Date(duplicate.scheduledAt))} ${clock(new Date(duplicate.scheduledAt))}）。`,
        };
      }
    } catch {
      // 列表读不到不影响新建:最坏情况是重复一条,不该因此设不成。
    }

    const minutesBefore = Math.max(0, Math.round((meeting.start.getTime() - at.getTime()) / 60_000));
    const prompt = reminderPrompt(meeting, minutesBefore);
    const title = `${TASK_PREFIX}${meeting.title}`.slice(0, 120);
    try {
      await schedule.createTask(sessionId, { title, prompt, timing: { kind: "at", at: at.toISOString() } });
    } catch (err) {
      logger.warn(`meeting-reminder: 排程失败: ${String((err as Error).message ?? err).slice(0, 200)}`);
      return { ok: false, summary: `微信提醒没设成：${String((err as Error).message ?? err).slice(0, 120)}` };
    }
    logger.info(`meeting-reminder: 「${meeting.title}」 ${dayStamp(meeting.start)} ${spanOf(meeting)}，提醒 ${dayStamp(at)} ${clock(at)}`);
    return {
      ok: true,
      scheduledAt: at,
      already: false,
      summary: `已设好：${dayStamp(at)} ${clock(at)} 在微信提醒你「${meeting.title}」（${minutesBefore > 0 ? `提前 ${minutesBefore} 分钟` : "马上开始"}）。`,
    };
  }

  /**
   * 转发的会议邀请:认出就排提醒,并把一句话交回调用方塞进给模型的消息,
   * 让 bot 的确认里别提"再设一条"。认不出、时间已过都返回 undefined。
   */
  async considerInvite(text: string): Promise<string | undefined> {
    const meeting = parseMeetingInvite(text);
    if (meeting === undefined) return undefined;
    const outcome = await this.schedule(meeting);
    if (!outcome.ok) return undefined;
    return outcome.already
      ? "（这场会议的提前 5 分钟微信提醒已经在了，不需要再设。）"
      : "（已自动为这场会议排好开始前 5 分钟的微信提醒，不需要再设。）";
  }
}

/** 注册 `meeting_reminder` 工具。只在微信会话里注册(由 bridge 调用)。 */
export function registerMeetingTool(agentCtx: Context, meetings: MeetingReminder): void {
  agentCtx.tools.register(
    defineTool({
      name: MEETING_TOOL,
      description:
        "设一条「会议开始前 5 分钟」的微信提醒:到点把会议主题、时间、会议号、入会链接和地点发到机主微信。"
        + "用户发来会议邀请(腾讯会议/飞书/钉钉/Zoom 等),或让你记一个会议(\"明天10点开会/评审/面试\")时,"
        + "在把这场会议照常记下(提醒事项/待办/日历)之后调用它。这不是普通的定时提醒,不要用 schedule_create 代替。"
        + "同一场会议只设一次;会议已经开始或 5 分钟内就要开始时它会如实说明。",
      parameters: {
        title: { type: "string", required: true, description: "会议主题,如「联通云盘PC客户端周会例会」。" },
        start: {
          type: "string",
          required: true,
          description: "开始时间,机主本地时间,写 \"YYYY-MM-DD HH:MM\"(如 \"2026-12-11 16:30\")。",
        },
        end: { type: "string", description: "结束时间,同样 \"YYYY-MM-DD HH:MM\";不知道就不填。" },
        details: {
          type: "string",
          description: "会议号、入会链接、地点、议程等,一行一条,原样保留,不要改写或省略。",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: { ok: { type: "boolean", required: true }, summary: { type: "string", required: true } },
        },
        render: (_args, value) => [{ type: "text", text: value.summary }],
      },
      async execute(args) {
        const a = args as { title?: string; start?: string; end?: string; details?: string };
        const title = (a.title ?? "").trim();
        if (title === "") return { ok: false, summary: "要有会议主题。" };
        const start = parseLocalDateTime(a.start ?? "");
        if (start === undefined) return { ok: false, summary: "开始时间要写成 YYYY-MM-DD HH:MM。" };
        const endText = (a.end ?? "").trim();
        const end = endText === "" ? undefined : parseLocalDateTime(endText);
        if (endText !== "" && end === undefined) return { ok: false, summary: "结束时间要写成 YYYY-MM-DD HH:MM。" };
        const details = (a.details ?? "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "");
        const outcome = await meetings.schedule({
          title,
          start,
          ...(end !== undefined && end.getTime() > start.getTime() ? { end } : {}),
          details,
        });
        return { ok: outcome.ok, summary: outcome.summary };
      },
    }),
  );
}
