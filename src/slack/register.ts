import { asClass, asFunction, InjectionMode, type AwilixContainer } from "awilix";
import {
  createBotDirectory,
  createMemberCache,
  listConversationMembers,
  listWorkspaceUsers,
} from "./adapters/membership.ts";
import { createIdentityResolver } from "./adapters/identity.ts";
import { createSocketClient, type SocketCtor } from "./adapters/socket.ts";
import { SlackSocketHub } from "./adapters/socket-hub.ts";
import { SlackStateStore } from "./adapters/state-store.ts";
import { SlackStatusBoard } from "./adapters/status-board.ts";
import { SlackWorkspace } from "./adapters/workspace.ts";
import { AcceptSlackEvent } from "./usecases/accept-slack-event.ts";
import { ComposeSlackReply } from "./usecases/compose-slack-reply.ts";
import { DeliverSlackReply } from "./usecases/deliver-slack-reply.ts";
import { DownloadSlackAttachments } from "./usecases/download-slack-attachments.ts";
import { EditSlackMessage } from "./usecases/edit-slack-message.ts";
import { LocateSlackReply } from "./usecases/locate-slack-reply.ts";
import { PruneSlackUploads } from "./usecases/prune-slack-uploads.ts";
import { RunSlackSocket } from "./usecases/run-slack-socket.ts";
import { SendSlackNotice } from "./usecases/send-slack-notice.ts";
import { StartTurnStatus, FinishTurnStatus } from "./usecases/turn-status.ts";
import { UploadSlackMedia } from "./usecases/upload-slack-media.ts";

export function registerSlack(container: AwilixContainer): void {
  container.register({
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
  });
}
