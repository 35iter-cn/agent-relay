import { asClass, asFunction, asValue, InjectionMode, type AwilixContainer } from "awilix";
import type { RelayConfig } from "./infra/config/types.ts";
import { PACKAGE_DIR } from "./infra/config/config.ts";
import { appendDailyJsonl } from "./infra/logging/log.ts";
import { MetaStore as InfraMetaStore } from "./adapters/persistence/sqlite/meta-store.ts";
import * as promptFiles from "./infra/prompts/files.ts";
import { expandAttachments } from "./infra/fs/attachments.ts";
import { pruneOldFiles } from "./infra/fs/retention.ts";
import { Prompts } from "./application/usecases/turns/prompts.ts";

import { ConversationStore } from "./adapters/persistence/sqlite/conversation-store.ts";
import { TurnStore } from "./adapters/persistence/sqlite/turn-store.ts";
import { DeliveryStore } from "./adapters/persistence/sqlite/delivery-store.ts";
import { ScheduleStore } from "./adapters/persistence/sqlite/schedule-store.ts";
import { LoopStore } from "./adapters/persistence/sqlite/loop-store.ts";
import { NoticeStore } from "./adapters/persistence/sqlite/notice-store.ts";
import { SoulStore } from "./adapters/persistence/sqlite/soul-store.ts";
import { RestartStore } from "./adapters/persistence/sqlite/restart-store.ts";
import { SlackStateStore } from "./adapters/persistence/sqlite/slack-state-store.ts";
import { FileCommandQueue } from "./adapters/commands/file-command-queue.ts";

import { ConversationCatalog } from "./application/usecases/conversations/catalog.ts";
import { ConversationService } from "./application/usecases/conversations/service.ts";
import { ConversationStatus } from "./application/usecases/conversations/conversation-status.ts";
import { ReloadConversation } from "./application/usecases/conversations/reload-conversation.ts";
import { DeliveryService } from "./application/usecases/delivery/service.ts";
import { NoticeService } from "./application/usecases/notices/service.ts";
import { SoulCatalog } from "./application/usecases/souls/catalog.ts";
import { SaveSoul } from "./application/usecases/souls/save-soul.ts";
import { DeleteSoul } from "./application/usecases/souls/delete-soul.ts";
import { BindSoul } from "./application/usecases/souls/bind-soul.ts";
import { SoulService } from "./application/usecases/souls/service.ts";
import { FireSchedule } from "./application/usecases/schedules/fire-schedule.ts";
import { CreateSchedule } from "./application/usecases/schedules/create-schedule.ts";
import { CancelSchedule } from "./application/usecases/schedules/cancel-schedule.ts";
import { StartDueSchedules } from "./application/usecases/schedules/start-due-schedules.ts";
import { ScheduleService } from "./application/usecases/schedules/service.ts";
import { LoopRoundCatalog } from "./application/usecases/loops/catalog.ts";
import { CreateLoop } from "./application/usecases/loops/create-loop.ts";
import { UpdateLoop } from "./application/usecases/loops/update-loop.ts";
import { SetLoopState } from "./application/usecases/loops/set-loop-state.ts";
import { DeleteLoop } from "./application/usecases/loops/delete-loop.ts";
import { RunLoopRound } from "./application/usecases/loops/run-loop-round.ts";
import { SettleRound } from "./application/usecases/loops/settle-round.ts";
import { StartDueLoops } from "./application/usecases/loops/start-due-loops.ts";
import { LoopService } from "./application/usecases/loops/service.ts";
import { TurnCatalog } from "./application/usecases/turns/catalog.ts";
import { TurnEvents } from "./application/usecases/turns/events.ts";
import { TurnProgress } from "./application/usecases/turns/progress.ts";
import { WorkerPool } from "./application/usecases/turns/worker-pool.ts";
import { TurnDeliveryFlow } from "./application/usecases/turns/delivery-flow.ts";
import { TurnOrphanFlow } from "./application/usecases/turns/orphan-flow.ts";
import { TurnPreparer } from "./application/usecases/turns/preparer.ts";
import { TurnControl } from "./application/usecases/turns/control.ts";
import { TurnRunner } from "./application/usecases/turns/runner.ts";
import { TurnScheduler } from "./application/usecases/turns/scheduler.ts";
import { TurnWatchdog } from "./application/usecases/turns/watchdog.ts";
import { AcceptInbound, SteerWake } from "./application/usecases/turns/intake.ts";
import { CancelTurn } from "./application/usecases/turns/cancel-turn.ts";
import { RestartTurn } from "./application/usecases/turns/restart-turn.ts";
import { RedeliverTurn } from "./application/usecases/turns/redeliver-turn.ts";
import { StopSession } from "./application/usecases/turns/stop-session.ts";
import { RecoverTurns } from "./application/usecases/turns/recover-turns.ts";
import { TickTurns } from "./application/usecases/turns/tick-turns.ts";
import { ReplyTurn } from "./application/usecases/turns/reply-turn.ts";
import { TurnService } from "./application/usecases/turns/service.ts";
import { Recovery } from "./application/usecases/runtime/recovery.ts";
import { PruneFiles } from "./application/usecases/runtime/prune.ts";
import { GetRestart } from "./application/usecases/runtime/get-restart.ts";
import { GetRestartActivity } from "./application/usecases/runtime/get-restart-activity.ts";
import { RequestRestart } from "./application/usecases/runtime/request-restart.ts";
import { CancelRestart } from "./application/usecases/runtime/cancel-restart.ts";
import { CheckRestart } from "./application/usecases/runtime/check-restart.ts";
import { CloseRestartSlot } from "./application/usecases/runtime/close-restart-slot.ts";
import { AutoUpgrade } from "./application/usecases/upgrades/auto-upgrade.ts";
import { createUpgradeHost, isGlobalInstall } from "./adapters/runtime/upgrade-host.ts";
import type { UpgradeHost, UpgradeStep } from "./application/ports/upgrade-host.ts";

import {
  createBotDirectory,
  createMemberCache,
  listConversationMembers,
  listWorkspaceUsers,
} from "./adapters/slack/membership.ts";
import { createIdentityResolver } from "./adapters/slack/identity.ts";
import { createSocketClient, type SocketCtor } from "./adapters/slack/socket.ts";
import { SlackSocketHub } from "./adapters/slack/socket-hub.ts";
import { SlackStatusBoard } from "./adapters/slack/status-board.ts";
import { SlackWorkspace } from "./adapters/slack/workspace.ts";
import { AcceptSlackEvent } from "./adapters/slack/usecases/accept-slack-event.ts";
import { ComposeSlackReply } from "./adapters/slack/usecases/compose-slack-reply.ts";
import { DeliverSlackReply } from "./adapters/slack/usecases/deliver-slack-reply.ts";
import { DownloadSlackAttachments } from "./adapters/slack/usecases/download-slack-attachments.ts";
import { EditSlackMessage } from "./adapters/slack/usecases/edit-slack-message.ts";
import { LocateSlackReply } from "./adapters/slack/usecases/locate-slack-reply.ts";
import { PruneSlackUploads } from "./adapters/slack/usecases/prune-slack-uploads.ts";
import { RunSlackSocket } from "./adapters/slack/usecases/run-slack-socket.ts";
import { SendSlackNotice } from "./adapters/slack/usecases/send-slack-notice.ts";
import { StartTurnStatus, FinishTurnStatus } from "./adapters/slack/usecases/turn-status.ts";
import { UploadSlackMedia } from "./adapters/slack/usecases/upload-slack-media.ts";

import {
  CancelTurnCommand,
  ListTurns,
  RedeliverTurnCommand,
  RestartTurnCommand,
} from "./adapters/commands/handlers/turn.ts";
import {
  CancelScheduleCommand,
  CreateScheduleCommand,
  ListSchedules,
} from "./adapters/commands/handlers/schedule.ts";
import {
  CreateLoopCommand,
  DeleteLoopCommand,
  ListLoops,
  RunLoopCommand,
  SetLoopStateCommand,
  UpdateLoopCommand,
} from "./adapters/commands/handlers/loop.ts";
import { ListLoopRounds, ListRounds } from "./adapters/commands/handlers/round.ts";
import {
  DeleteSoulCommand,
  ListSouls,
  LoadSoulCommand,
  SetSoulCommand,
  ShowSoul,
  UnloadSoulCommand,
} from "./adapters/commands/handlers/soul.ts";
import {
  ReloadConversationCommand,
  ShowConversationStatus,
} from "./adapters/commands/handlers/conversation.ts";
import { EmitNoticeCommand, ListNotices, ShowNotice } from "./adapters/commands/handlers/notice.ts";
import {
  CancelRestartCommand,
  RequestRestartCommand,
  ShowRestartStatus,
} from "./adapters/commands/handlers/restart.ts";
import { GetStatusInfo, StopDaemon } from "./adapters/commands/handlers/system.ts";
import { DispatchCommand } from "./adapters/commands/dispatch-command.ts";
import { DrainCommands } from "./adapters/commands/drain-commands.ts";
import type { CommandUseCase } from "./adapters/commands/model.ts";

const disabled = (error: string): UpgradeStep => ({ ok: false, error });

const disabledUpgradeHost: UpgradeHost = {
  enabled: false,
  runningVersion: "",
  installedVersion: () => "",
  latestRelease: async () => null,
  supervised: async () => false,
  backupState: () => "",
  installRelease: async () => disabled("upgrade-disabled"),
  refreshService: async () => disabled("upgrade-disabled"),
};

export function registerRelay(
  container: AwilixContainer,
  upgradeOverride?: UpgradeHost | null,
): void {
  container.register({
    conversationStore: asClass(ConversationStore).singleton(),
    conversationCatalog: asClass(ConversationCatalog).singleton(),
    conversations: asClass(ConversationService).singleton(),
    conversationStatus: asClass(ConversationStatus).singleton(),
    reloadConversation: asClass(ReloadConversation).singleton(),

    soulStore: asClass(SoulStore).singleton(),
    soulCatalog: asClass(SoulCatalog).singleton(),
    saveSoul: asClass(SaveSoul).singleton(),
    deleteSoul: asClass(DeleteSoul).singleton(),
    bindSoul: asClass(BindSoul).singleton(),
    souls: asClass(SoulService).singleton(),

    noticeStore: asClass(NoticeStore).singleton(),
    notices: asClass(NoticeService).singleton(),

    deliveryStore: asClass(DeliveryStore).singleton(),
    delivery: asClass(DeliveryService).singleton(),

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
        ),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),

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

    scheduleStore: asClass(ScheduleStore).singleton(),
    fireSchedule: asClass(FireSchedule).singleton(),
    createSchedule: asClass(CreateSchedule).singleton(),
    cancelSchedule: asClass(CancelSchedule).singleton(),
    startDueSchedules: asClass(StartDueSchedules).singleton(),
    schedules: asClass(ScheduleService).singleton(),

    promptStore: asFunction(
      ({
        promptFiles: files,
        config: relayConfig,
      }: {
        promptFiles: typeof promptFiles;
        config: RelayConfig;
      }) =>
        files.createPromptStore({
          dir: relayConfig.promptsDir,
          userDir: relayConfig.userPromptsDir,
        }),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
    prompts: asClass(Prompts).singleton(),
    metaStore: asClass(InfraMetaStore).singleton(),
    appendLog: asFunction(
      ({ logDir }: { logDir: string }) =>
        (record: Record<string, unknown>) =>
          appendDailyJsonl(logDir, record),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
    commandQueue: asClass(FileCommandQueue).singleton(),
    expandAttachments: asValue(expandAttachments),
    pruneOldFiles: asValue(pruneOldFiles),

    slackWorkspace: asClass(SlackWorkspace).singleton(),
    slackStateStore: asClass(SlackStateStore).singleton(),
    slackIdentity: asFunction(
      ({ slackWorkspace }: { slackWorkspace: SlackWorkspace }) =>
        createIdentityResolver({
          bots: slackWorkspace.bots,
          configDir: slackWorkspace.relayConfig.configDir ?? null,
          fetchFn: slackWorkspace.fetchFn,
        }),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
    slackBotDirectory: asFunction(
      ({ slackWorkspace }: { slackWorkspace: SlackWorkspace }) =>
        createBotDirectory({
          listUsers: async () => {
            const api = slackWorkspace.apiFormForBot(slackWorkspace.primaryId);
            if (!api) throw new Error("no bot token for users.list");
            return listWorkspaceUsers(api);
          },
        }),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
    slackMembership: asFunction(
      ({
        slackWorkspace,
        slackBotDirectory,
      }: {
        slackWorkspace: SlackWorkspace;
        slackBotDirectory: ReturnType<typeof createBotDirectory>;
      }) =>
        createMemberCache({
          bots: slackWorkspace.bots,
          directory: slackBotDirectory,
          listMembers: async (channel) => {
            const api = slackWorkspace.apiFormForBot(slackWorkspace.primaryId);
            if (!api) throw new Error("no bot token for conversations.members");
            return listConversationMembers(api, channel);
          },
        }),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
    slackSocketClient: asFunction(
      ({
        slackWorkspace,
        slackStateStore,
      }: {
        slackWorkspace: SlackWorkspace;
        slackStateStore: SlackStateStore;
      }) =>
        createSocketClient({
          Socket: WebSocket as unknown as SocketCtor,
          fetchFn: slackWorkspace.fetchFn,
          alertOnce: (kind, text) => slackStateStore.alertOnce(kind, text),
        }),
      { injectionMode: InjectionMode.PROXY },
    ).singleton(),
    slackSocketHub: asClass(SlackSocketHub).singleton(),
    slackStatusBoard: asClass(SlackStatusBoard).singleton(),
    composeSlackReply: asClass(ComposeSlackReply).singleton(),
    deliverSlackReply: asClass(DeliverSlackReply).singleton(),
    editSlackMessage: asClass(EditSlackMessage).singleton(),
    locateSlackReply: asClass(LocateSlackReply).singleton(),
    uploadSlackMedia: asClass(UploadSlackMedia).singleton(),
    sendSlackNotice: asClass(SendSlackNotice).singleton(),
    downloadSlackAttachments: asClass(DownloadSlackAttachments).singleton(),
    pruneSlackUploads: asClass(PruneSlackUploads).singleton(),
    startTurnStatus: asClass(StartTurnStatus).singleton(),
    finishTurnStatus: asClass(FinishTurnStatus).singleton(),
    acceptSlackEvent: asClass(AcceptSlackEvent).singleton(),
    runSlackSocket: asClass(RunSlackSocket).singleton(),

    restartStore: asClass(RestartStore).singleton(),
    getRestart: asClass(GetRestart).singleton(),
    restartActivity: asClass(GetRestartActivity).singleton(),
    requestRestart: asClass(RequestRestart).singleton(),
    cancelRestart: asClass(CancelRestart).singleton(),
    checkRestart: asClass(CheckRestart).singleton(),
    closeRestartSlot: asClass(CloseRestartSlot).singleton(),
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

    packageDir: asValue(PACKAGE_DIR),
    upgradeHost:
      upgradeOverride !== undefined
        ? asValue(upgradeOverride ?? disabledUpgradeHost)
        : asFunction(
            ({
              config,
              packageDir,
              backupState,
            }: {
              config: RelayConfig;
              packageDir: string;
              backupState: (from: string) => string;
            }) => {
              if (config.autoUpgrade === false || !isGlobalInstall(packageDir))
                return disabledUpgradeHost;
              return createUpgradeHost(config, { packageDir, backupState });
            },
            { injectionMode: InjectionMode.PROXY },
          ).singleton(),
    autoUpgrade: asClass(AutoUpgrade).singleton(),
  });
}
