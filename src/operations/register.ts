import { asClass, asFunction, InjectionMode, type AwilixContainer } from "awilix";
import { RestartStore, RestartService } from "./restart.ts";
import { Recovery } from "./recovery.ts";
import { PruneFiles } from "./prune.ts";
import {
  CancelTurnCommand,
  ListTurns,
  RedeliverTurnCommand,
  RestartTurnCommand,
} from "./usecases/commands/turn.ts";
import {
  CancelScheduleCommand,
  CreateScheduleCommand,
  ListSchedules,
} from "./usecases/commands/schedule.ts";
import {
  CreateLoopCommand,
  DeleteLoopCommand,
  ListLoops,
  RunLoopCommand,
  SetLoopStateCommand,
  UpdateLoopCommand,
} from "./usecases/commands/loop.ts";
import { ListLoopRounds, ListRounds } from "./usecases/commands/round.ts";
import {
  DeleteSoulCommand,
  ListSouls,
  LoadSoulCommand,
  SetSoulCommand,
  ShowSoul,
  UnloadSoulCommand,
} from "./usecases/commands/soul.ts";
import {
  ReloadConversationCommand,
  ShowConversationStatus,
} from "./usecases/commands/conversation.ts";
import { EmitNoticeCommand, ListNotices, ShowNotice } from "./usecases/commands/notice.ts";
import {
  CancelRestartCommand,
  RequestRestartCommand,
  ShowRestartStatus,
} from "./usecases/commands/restart.ts";
import { GetStatusInfo, StopDaemon } from "./usecases/commands/system.ts";
import { DispatchCommand } from "./usecases/dispatch-command.ts";
import { DrainCommands } from "./usecases/drain-commands.ts";
import type { CommandUseCase } from "./model/command.ts";

export function registerOperations(container: AwilixContainer): void {
  container.register({
    restartStore: asClass(RestartStore).singleton(),
    restart: asClass(RestartService).singleton(),
    recovery: asClass(Recovery).singleton(),
    pruneFiles: asClass(PruneFiles).singleton(),
    listTurns: asClass(ListTurns).singleton(),
    cancelTurnCommand: asClass(CancelTurnCommand).singleton(),
    restartTurnCommand: asClass(RestartTurnCommand).singleton(),
    redeliverTurnCommand: asClass(RedeliverTurnCommand).singleton(),
    createScheduleCommand: asClass(CreateScheduleCommand).singleton(),
    listSchedules: asClass(ListSchedules).singleton(),
    cancelScheduleCommand: asClass(CancelScheduleCommand).singleton(),
    listLoops: asClass(ListLoops).singleton(),
    createLoopCommand: asClass(CreateLoopCommand).singleton(),
    runLoopCommand: asClass(RunLoopCommand).singleton(),
    setLoopStateCommand: asClass(SetLoopStateCommand).singleton(),
    updateLoopCommand: asClass(UpdateLoopCommand).singleton(),
    deleteLoopCommand: asClass(DeleteLoopCommand).singleton(),
    listLoopRounds: asClass(ListLoopRounds).singleton(),
    listRounds: asClass(ListRounds).singleton(),
    listSouls: asClass(ListSouls).singleton(),
    showSoul: asClass(ShowSoul).singleton(),
    setSoulCommand: asClass(SetSoulCommand).singleton(),
    deleteSoulCommand: asClass(DeleteSoulCommand).singleton(),
    loadSoulCommand: asClass(LoadSoulCommand).singleton(),
    unloadSoulCommand: asClass(UnloadSoulCommand).singleton(),
    showConversationStatus: asClass(ShowConversationStatus).singleton(),
    reloadConversationCommand: asClass(ReloadConversationCommand).singleton(),
    emitNoticeCommand: asClass(EmitNoticeCommand).singleton(),
    listNotices: asClass(ListNotices).singleton(),
    showNotice: asClass(ShowNotice).singleton(),
    requestRestartCommand: asClass(RequestRestartCommand).singleton(),
    cancelRestartCommand: asClass(CancelRestartCommand).singleton(),
    showRestartStatus: asClass(ShowRestartStatus).singleton(),
    getStatusInfo: asClass(GetStatusInfo).singleton(),
    stopDaemon: asClass(StopDaemon).singleton(),
    commandHandlers: asFunction(
      ({
        listTurns,
        cancelTurnCommand,
        restartTurnCommand,
        redeliverTurnCommand,
        createScheduleCommand,
        listSchedules,
        cancelScheduleCommand,
        listLoops,
        createLoopCommand,
        runLoopCommand,
        setLoopStateCommand,
        updateLoopCommand,
        deleteLoopCommand,
        listLoopRounds,
        listRounds,
        listSouls,
        showSoul,
        setSoulCommand,
        deleteSoulCommand,
        loadSoulCommand,
        unloadSoulCommand,
        showConversationStatus,
        reloadConversationCommand,
        emitNoticeCommand,
        listNotices,
        showNotice,
        requestRestartCommand,
        cancelRestartCommand,
        showRestartStatus,
        getStatusInfo,
        stopDaemon,
      }: {
        listTurns: ListTurns;
        cancelTurnCommand: CancelTurnCommand;
        restartTurnCommand: RestartTurnCommand;
        redeliverTurnCommand: RedeliverTurnCommand;
        createScheduleCommand: CreateScheduleCommand;
        listSchedules: ListSchedules;
        cancelScheduleCommand: CancelScheduleCommand;
        listLoops: ListLoops;
        createLoopCommand: CreateLoopCommand;
        runLoopCommand: RunLoopCommand;
        setLoopStateCommand: SetLoopStateCommand;
        updateLoopCommand: UpdateLoopCommand;
        deleteLoopCommand: DeleteLoopCommand;
        listLoopRounds: ListLoopRounds;
        listRounds: ListRounds;
        listSouls: ListSouls;
        showSoul: ShowSoul;
        setSoulCommand: SetSoulCommand;
        deleteSoulCommand: DeleteSoulCommand;
        loadSoulCommand: LoadSoulCommand;
        unloadSoulCommand: UnloadSoulCommand;
        showConversationStatus: ShowConversationStatus;
        reloadConversationCommand: ReloadConversationCommand;
        emitNoticeCommand: EmitNoticeCommand;
        listNotices: ListNotices;
        showNotice: ShowNotice;
        requestRestartCommand: RequestRestartCommand;
        cancelRestartCommand: CancelRestartCommand;
        showRestartStatus: ShowRestartStatus;
        getStatusInfo: GetStatusInfo;
        stopDaemon: StopDaemon;
      }): Record<string, CommandUseCase> => ({
        "turn-list": listTurns,
        "turn-cancel": cancelTurnCommand,
        "turn-restart": restartTurnCommand,
        "turn-redeliver": redeliverTurnCommand,
        "schedule-create": createScheduleCommand,
        "schedule-list": listSchedules,
        "schedule-cancel": cancelScheduleCommand,
        "loop-list": listLoops,
        "loop-create": createLoopCommand,
        "loop-run": runLoopCommand,
        "loop-state": setLoopStateCommand,
        "loop-update": updateLoopCommand,
        "loop-delete": deleteLoopCommand,
        "loop-rounds": listLoopRounds,
        "round-list": listRounds,
        "soul-list": listSouls,
        "soul-show": showSoul,
        "soul-set": setSoulCommand,
        "soul-delete": deleteSoulCommand,
        "soul-load": loadSoulCommand,
        "soul-unload": unloadSoulCommand,
        "conversation-status": showConversationStatus,
        "conversation-reload": reloadConversationCommand,
        "notice-emit": emitNoticeCommand,
        "notice-list": listNotices,
        "notice-show": showNotice,
        restart: requestRestartCommand,
        "restart-cancel": cancelRestartCommand,
        "restart-status": showRestartStatus,
        "status-info": getStatusInfo,
        stop: stopDaemon,
      }),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
    dispatchCommand: asClass(DispatchCommand).singleton(),
    drainCommands: asClass(DrainCommands).singleton(),
  });
}
