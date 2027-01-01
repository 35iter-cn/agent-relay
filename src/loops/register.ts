import { asClass, asFunction, InjectionMode, type AwilixContainer } from "awilix";
import { LoopStore } from "./store.ts";
import { LoopRoundCatalog } from "./catalog.ts";
import { CreateLoop } from "./create-loop.ts";
import { UpdateLoop } from "./update-loop.ts";
import { SetLoopState } from "./set-loop-state.ts";
import { DeleteLoop } from "./delete-loop.ts";
import { RunLoopRound } from "./run-loop-round.ts";
import { SettleRound } from "./settle-round.ts";
import { StartDueLoops } from "./start-due-loops.ts";
import { LoopService } from "./service.ts";

export function registerLoops(container: AwilixContainer): void {
  container.register({
    loopStore: asClass(LoopStore).singleton(),
    loopRoundCatalog: asClass(LoopRoundCatalog).singleton(),
    createLoop: asClass(CreateLoop).singleton(),
    updateLoop: asClass(UpdateLoop).singleton(),
    setLoopState: asClass(SetLoopState).singleton(),
    deleteLoop: asClass(DeleteLoop).singleton(),
    runLoopRound: asClass(RunLoopRound).singleton(),
    settleRound: asClass(SettleRound).singleton(),
    startDueLoops: asClass(StartDueLoops).singleton(),
    loops: asFunction(
      ({
        loopRoundCatalog,
        createLoop,
        updateLoop,
        setLoopState,
        deleteLoop,
        runLoopRound,
        startDueLoops,
        settleRound,
        turnCatalog,
      }) =>
        new LoopService(
          loopRoundCatalog,
          createLoop,
          updateLoop,
          setLoopState,
          deleteLoop,
          runLoopRound,
          startDueLoops,
          settleRound,
          turnCatalog,
        ),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
  });
}
