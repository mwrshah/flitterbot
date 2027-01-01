import type { QueueItem } from "./turn-queue.ts";

type SwimlaneRuntimeSnapshot = {
  messageCount: number;
  busy: boolean;
  id?: string;
  sessionFile?: string;
  lastPromptAt?: string;
  lastEventAt?: string;
  currentItem?: QueueItem;
};

export class SwimlaneState {
  private readonly steeredItems: QueueItem[] = [];
  private currentItemAwaitingUserMessage = false;
  private snapshot: SwimlaneRuntimeSnapshot = {
    messageCount: 0,
    busy: false,
  };

  initialize(id: string, sessionFile: string | undefined, messageCount: number): void {
    this.steeredItems.length = 0;
    this.currentItemAwaitingUserMessage =
      this.snapshot.busy && this.snapshot.currentItem?.source !== "hook";
    this.snapshot.id = id;
    this.snapshot.sessionFile = sessionFile;
    this.snapshot.messageCount = messageCount;
    this.snapshot.lastEventAt = new Date().toISOString();
  }

  notePrompt(messageCount: number): string {
    const now = new Date().toISOString();
    this.snapshot.lastPromptAt = now;
    this.snapshot.lastEventAt = now;
    this.snapshot.messageCount = messageCount;
    return now;
  }

  noteEvent(messageCount?: number): string {
    const now = new Date().toISOString();
    this.snapshot.lastEventAt = now;
    if (typeof messageCount === "number") this.snapshot.messageCount = messageCount;
    return now;
  }

  setBusy(busy: boolean, item?: QueueItem): void {
    this.snapshot.busy = busy;
    this.snapshot.currentItem = item;
    this.currentItemAwaitingUserMessage = busy && item?.source !== "hook";
    if (!busy) {
      this.snapshot.currentItem = undefined;
    }
  }

  addSteeredItem(item: QueueItem): void {
    this.steeredItems.push(item);
  }

  takeUserMessageItem(): QueueItem | undefined {
    if (this.currentItemAwaitingUserMessage) {
      this.currentItemAwaitingUserMessage = false;
      return this.snapshot.currentItem;
    }
    const admitted = this.steeredItems.shift();
    const current = this.snapshot.currentItem;
    if (current && admitted?.images?.length) {
      this.snapshot.currentItem = {
        ...current,
        images: [...(current.images ?? []), ...admitted.images],
      };
    }
    return admitted;
  }

  peekUserMessageItem(): QueueItem | undefined {
    return this.currentItemAwaitingUserMessage ? this.snapshot.currentItem : this.steeredItems[0];
  }

  removeSteeredItem(item: QueueItem): void {
    const index = this.steeredItems.indexOf(item);
    if (index !== -1) this.steeredItems.splice(index, 1);
  }

  getSnapshot(): SwimlaneRuntimeSnapshot {
    return { ...this.snapshot };
  }
}
