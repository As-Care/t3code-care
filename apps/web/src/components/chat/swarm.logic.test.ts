import { ProviderDriverKind } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { swarmFrame, swarmTimeline } from "./swarm.logic";

it("replays a worker's completion and reassignment without applying later messages early", () => {
  const { events } = swarmTimeline({
    title: "",
    goal: "",
    members: [],
    truncated: false,
    messages: (
      [
        ["coordinator", "@reader Check the [done] marker for @unknown", true],
        ["reader", "@coordinator [done] First review"],
        ["coordinator", "@reader Review the update", true],
        ["tester", "@coordinator [done] Tested"],
        ["coordinator", "Thanks @tester"],
        ["coordinator", "@reader Coordinate with @tester", true],
        ["coordinator", "@reader, @tester: run final checks", true],
        ["reader", "@coordinator [done] Checked"],
        ["coordinator", "@reader Thanks"],
        ["coordinator", "@reader Please fix the review finding"],
        ["reader", "@coordinator [done] Fixed"],
        ["coordinator", "@reader Thanks"],
        ["coordinator", "@newbie Check the output with @unknown", true],
      ] as const
    ).map(([agent, text, brief], index) => ({
      seq: index + 1,
      agent,
      text,
      channel: "",
      brief: brief ?? false,
      time: "",
    })),
  });
  const first = swarmFrame(events, 1);
  expect([...first.seen]).toEqual(["coordinator", "reader"]);
  expect([...first.done]).toEqual(["reader"]);
  expect(first.latest.get("reader")?.seq).toBe(2);
  const last = swarmFrame(events, 4);
  expect([...last.done]).toEqual(["tester"]);
  expect(last.briefs.get("reader")).toBe("@reader Review the update");
  expect(last.latest.get("reader")?.seq).toBe(3);
  expect(last.latest.get("tester")?.seq).toBe(4);
  const referenced = swarmFrame(events, 5);
  expect([...referenced.done]).toEqual(["tester"]);
  expect(referenced.mentions.get("coordinator")?.has("tester")).toBe(true);
  expect(events[5]?.targets).toEqual(["reader"]);
  expect(referenced.latest.get("tester")?.seq).toBe(4);
  const reassigned = swarmFrame(events, 6);
  expect([...reassigned.done]).toEqual([]);
  expect(events[6]?.targets).toEqual(["reader", "tester"]);
  expect(swarmFrame(events, 8).done.has("reader")).toBe(true);
  const followUp = swarmFrame(events, 9);
  expect(followUp.done.has("reader")).toBe(false);
  expect(followUp.briefs.get("reader")).toBe("@reader Please fix the review finding");
  expect(swarmFrame(events, 11).done.has("reader")).toBe(true);
  expect(events[12]?.targets).toEqual(["newbie"]);
  expect(events[12]?.mentions).toEqual(["newbie"]);
  const prior = { done: ["reader"], assigned: ["reader", "tester"] };
  const retained = events.slice(9);
  const resumed = swarmFrame(retained, 0, prior);
  expect(resumed.done).toEqual(followUp.done);
  expect(resumed.seen.has("tester")).toBe(true);
  expect(swarmFrame(retained, 1, prior).done).toEqual(swarmFrame(events, 10).done);
});

it("only replays structured deliveries and lifecycle changes on a Codex board", () => {
  const base = {
    agent: "worker",
    text: "@coordinator [done] quoted output",
    channel: "",
    time: "",
    brief: false,
  };
  const { events } = swarmTimeline({
    source: ProviderDriverKind.make("codex"),
    title: "",
    goal: "",
    members: [],
    truncated: false,
    messages: [
      { ...base, seq: 1, status: "running" },
      { ...base, seq: 2, status: "completed", target: "coordinator" },
      { ...base, seq: 3, status: "waiting", text: "" },
      { ...base, seq: 4, status: "interrupted", text: "" },
    ],
  });
  const initial = swarmFrame(events, 0);
  expect(initial.current?.targets).toEqual([]);
  expect(initial.done.size).toBe(0);
  expect(swarmFrame(events, 1).done.has("worker")).toBe(true);
  expect(swarmFrame(events, 2).done.size).toBe(0);
  expect(swarmFrame(events, 3).statuses.get("worker")).toBe("interrupted");
});
