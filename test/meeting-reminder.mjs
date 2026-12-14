/** Offline checks for meeting invite parsing and the 5-minute WeChat reminder. */
import assert from "node:assert/strict";
import { test } from "node:test";

// 会议时间都是本地墙上时间:钉死一个时区,让断言在别的机器上也成立。
process.env.TZ = "Asia/Shanghai";

const {
  MEETING_LEAD_MINUTES,
  MEETING_TOOL,
  MeetingReminder,
  parseLocalDateTime,
  parseMeetingInvite,
  reminderPrompt,
} = await import("../lib/meeting-reminder.js");

/** 一条真实的腾讯会议邀请(微信里转发的原文,2026-12-11 16:30 的周会)。 */
const INVITE = [
  "@周知 @左颖 @王天昊 @李平 ",
  "李科润 邀请您参加腾讯会议",
  "会议主题：联通云盘PC客户端周会例会",
  "会议时间：2026/12/11 16:30-17:00 (GMT+08:00) 中国标准时间 - 北京",
  "",
  "点击链接入会，或添加至会议列表：",
  "https://meeting.tencent.com/dm/g7IlBPUJsO0Q",
  "",
  "#腾讯会议：798-6756-6186",
  "",
  "复制该信息，打开手机腾讯会议即可参与",
].join("\n");

const local = (h, mi, day = 11) => new Date(2026, 11, day, h, mi, 0, 0);

test("a forwarded Tencent Meeting invite is understood", () => {
  const meeting = parseMeetingInvite(INVITE);
  assert.ok(meeting);
  assert.equal(meeting.title, "联通云盘PC客户端周会例会");
  assert.equal(meeting.start.getTime(), local(16, 30).getTime());
  assert.equal(meeting.end?.getTime(), local(17, 0).getTime());
  assert.ok(meeting.details.includes("会议号：798-6756-6186"));
  assert.ok(meeting.details.includes("入会链接：https://meeting.tencent.com/dm/g7IlBPUJsO0Q"));
});

test("place and a hyphen-free time are handled", () => {
  const meeting = parseMeetingInvite("会议主题：项目评审\n会议时间：2026-12-12 09:05\n会议地点：3 楼会议室");
  assert.ok(meeting);
  assert.equal(meeting.start.getTime(), new Date(2026, 11, 12, 9, 5).getTime());
  assert.equal(meeting.end, undefined);
  assert.ok(meeting.details.includes("地点：3 楼会议室"));
});

test("the meeting number written as plain 会议, and an agenda line, are kept", () => {
  const meeting = parseMeetingInvite("会议主题：季度复盘\n会议时间：2026-12-15 14:00\n会议：123-456-789\n议程：回顾 Q4、定 Q1 目标");
  assert.ok(meeting);
  assert.ok(meeting.details.includes("会议号：123-456-789"));
  assert.ok(meeting.details.includes("议题：回顾 Q4、定 Q1 目标"));
});

test("casual mentions of a meeting are not invites", () => {
  assert.equal(parseMeetingInvite("明天10点开会，提醒我一下"), undefined);
  assert.equal(parseMeetingInvite("会议主题：只有主题没有时间"), undefined);
  assert.equal(parseMeetingInvite("会议时间：2026/12/11 16:30"), undefined);
});

test("the tool's start format is parsed as local wall time", () => {
  assert.equal(parseLocalDateTime("2026-12-11 16:30")?.getTime(), local(16, 30).getTime());
  assert.equal(parseLocalDateTime("2026/12/11 16:30")?.getTime(), local(16, 30).getTime());
  assert.equal(parseLocalDateTime("2026-12-11T16:30:00")?.getTime(), local(16, 30).getTime());
  assert.equal(parseLocalDateTime("2026-02-30 10:00"), undefined);
  assert.equal(parseLocalDateTime("明天10点"), undefined);
});

function fakeSchedule(tasks = []) {
  const created = [];
  return {
    created,
    createTask: async (_sessionId, step) => {
      const request = { ...step, at: step.timing.at };
      created.push(request);
      return { id: `t${created.length}`, scheduledAt: step.timing.at };
    },
    listSessionTasks: async () => tasks,
  };
}

function reminder(now, schedule) {
  return new MeetingReminder({
    getSchedule: () => schedule,
    sessionId: () => "session-wechat",
    now: () => now,
  });
}

test("a meeting 90 minutes out is reminded 5 minutes before, with its content", async () => {
  const schedule = fakeSchedule();
  const meeting = parseMeetingInvite(INVITE);
  const outcome = await reminder(local(15, 0), schedule).schedule(meeting);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.scheduledAt.getTime(), local(16, 25).getTime());
  assert.equal(MEETING_LEAD_MINUTES, 5);
  const request = schedule.created[0];
  assert.equal(request.at, local(16, 25).toISOString());
  assert.equal(request.title, "会议提醒：联通云盘PC客户端周会例会");
  assert.match(request.prompt, /还有 5 分钟开始「联通云盘PC客户端周会例会」（16:30–17:00）/);
  assert.match(request.prompt, /会议号：798-6756-6186/);
  assert.match(request.prompt, /入会链接：https:\/\/meeting\.tencent\.com\/dm\/g7IlBPUJsO0Q/);
});

test("the same meeting is not scheduled twice", async () => {
  const target = local(16, 25);
  const schedule = fakeSchedule([
    { id: "t-old", prompt: reminderPrompt(parseMeetingInvite(INVITE), 5), scheduledAt: target.toISOString() },
  ]);
  const outcome = await reminder(local(15, 0), schedule).schedule(parseMeetingInvite(INVITE));
  assert.equal(outcome.ok, true);
  assert.equal(outcome.already, true);
  assert.equal(schedule.created.length, 0);
});

test("a meeting already under way is refused, a nearly-started one is sent at once", async () => {
  const now = local(16, 30);
  const started = await reminder(now, fakeSchedule()).schedule({
    title: "已开始的会", start: local(16, 29), details: [],
  });
  assert.equal(started.ok, false);

  const schedule = fakeSchedule();
  const soon = await reminder(now, schedule).schedule({ title: "马上开的会", start: local(16, 33), details: [] });
  assert.equal(soon.ok, true);
  assert.equal(schedule.created[0].at, new Date(now.getTime() + 15_000).toISOString());
  assert.match(schedule.created[0].prompt, /还有 3 分钟开始「马上开的会」/);
});

test("an auto-parsed invite hands the model a note, casual text hands nothing", async () => {
  const schedule = fakeSchedule();
  const meetings = reminder(local(15, 0), schedule);
  const note = await meetings.considerInvite(INVITE);
  assert.match(note, /已自动为这场会议排好/);
  assert.equal(schedule.created.length, 1);
  assert.equal(await meetings.considerInvite("明天10点开会"), undefined);
});

test("without a host schedule the tool says so instead of pretending", async () => {
  const outcome = await reminder(local(15, 0), undefined).schedule({
    title: "周会", start: local(16, 30), details: [],
  });
  assert.equal(outcome.ok, false);
  assert.match(outcome.summary, /定时服务/);
});

test("the tool is named what the prompt rule calls", () => {
  assert.equal(MEETING_TOOL, "meeting_reminder");
});

test("the tool wires its arguments into a 5-minute reminder", async () => {
  const { registerMeetingTool } = await import("../lib/meeting-reminder.js");
  const schedule = fakeSchedule();
  let tool;
  registerMeetingTool({ tools: { register: (definition) => { tool = definition; return () => {}; } } }, reminder(local(15, 0), schedule));
  assert.equal(tool.name, "meeting_reminder");
  const outcome = await tool.execute({
    title: "项目评审",
    start: "2026-12-11 16:30",
    end: "2026-12-11 17:00",
    details: "会议号：111-222-333\n地点：3 楼会议室",
  }, {});
  assert.equal(outcome.ok, true);
  assert.equal(schedule.created.length, 1);
  assert.equal(schedule.created[0].at, local(16, 25).toISOString());
  assert.match(schedule.created[0].prompt, /项目评审/);
  assert.match(schedule.created[0].prompt, /地点：3 楼会议室/);

  const broken = await tool.execute({ title: "评审", start: "明天10点" }, {});
  assert.equal(broken.ok, false);
});
