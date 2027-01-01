import { asClass, asFunction, InjectionMode, type AwilixContainer } from "awilix";
import { TurnStore } from "./store.ts";
import { TurnCatalog } from "./catalog.ts";
import { TurnEvents } from "./events.ts";
import { TurnProgress } from "./progress.ts";
import { WorkerPool } from "./worker-pool.ts";
import { TurnDeliveryFlow } from "./delivery-flow.ts";
import { TurnOrphanFlow } from "./orphan-flow.ts";
import { TurnPreparer } from "./preparer.ts";
import { TurnControl } from "./control.ts";
import { TurnRunner } from "./runner.ts";
import { TurnScheduler } from "./scheduler.ts";
import { TurnWatchdog } from "./watchdog.ts";
import { AcceptInbound, SteerWake } from "./intake.ts";
import { CancelTurn } from "./cancel-turn.ts";
import { RestartTurn } from "./restart-turn.ts";
import { RedeliverTurn } from "./redeliver-turn.ts";
import { StopSession } from "./stop-session.ts";
import { RecoverTurns } from "./recover-turns.ts";
import { TickTurns } from "./tick-turns.ts";
import { ReplyTurn } from "./reply-turn.ts";
import { TurnService } from "./service.ts";

export function registerTurns(container: AwilixContainer): void {
  container.register({
    turnStore: asClass(TurnStore).singleton(),
    turnCatalog: asClass(TurnCatalog).singleton(),
    turnEvents: asClass(TurnEvents).singleton(),
    turnProgress: asClass(TurnProgress).singleton(),
    workerPool: asClass(WorkerPool).singleton(),
    turnDeliveryFlow: asClass(TurnDeliveryFlow).singleton(),
    turnOrphanFlow: asClass(TurnOrphanFlow).singleton(),
    turnPreparer: asClass(TurnPreparer).singleton(),
    turnControl: asClass(TurnControl).singleton(),
    turnRunner: asClass(TurnRunner).singleton(),
    turnScheduler: asClass(TurnScheduler).singleton(),
    turnWatchdog: asClass(TurnWatchdog).singleton(),
    acceptInbound: asClass(AcceptInbound).singleton(),
    steerWake: asClass(SteerWake).singleton(),
    cancelTurn: asClass(CancelTurn).singleton(),
    restartTurn: asClass(RestartTurn).singleton(),
    redeliverTurn: asClass(RedeliverTurn).singleton(),
    stopSession: asClass(StopSession).singleton(),
    recoverTurns: asClass(RecoverTurns).singleton(),
    tickTurns: asClass(TickTurns).singleton(),
    replyTurn: asClass(ReplyTurn).singleton(),
    turns: asFunction(
      ({
        turnCatalog,
        acceptInbound,
        steerWake,
        cancelTurn,
        restartTurn,
        redeliverTurn,
        stopSession,
        recoverTurns,
        tickTurns,
        turnScheduler,
        workerPool,
        turnEvents,
        replyTurn,
        now,
      }) =>
        new TurnService(
          turnCatalog,
          acceptInbound,
          steerWake,
          cancelTurn,
          restartTurn,
          redeliverTurn,
          stopSession,
          recoverTurns,
          tickTurns,
          turnScheduler,
          workerPool,
          turnEvents,
          replyTurn,
          now,
        ),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
  });
}
