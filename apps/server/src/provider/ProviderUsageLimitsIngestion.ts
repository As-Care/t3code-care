import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import { QuotaProtection } from "./QuotaProtection.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const protection = yield* QuotaProtection;
    const orchestrator = yield* OrchestratorV2;
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" || event.type === "thread.deleted"
          ? protection.reconcile
          : Effect.void,
      ),
    );
    yield* forkParked(Effect.repeat(protection.monitor, Schedule.spaced("30 seconds")));
  }),
);
