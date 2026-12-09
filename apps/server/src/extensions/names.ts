import { FAIL_CLOSED, type ActionName, type EventName } from "@glade/core";

type Missing<List extends readonly string[], Union extends string> = Exclude<Union, List[number]>;
type Extra<List extends readonly string[], Union extends string> = Exclude<List[number], Union>;
type Exactly<List extends readonly string[], Union extends string> = [Missing<List, Union>] extends [never]
  ? [Extra<List, Union>] extends [never]
    ? List
    : never
  : never;

const eventNames = [
  "leaf.created",
  "leaf.started",
  "leaf.stopped",
  "leaf.destroyed",
  "session.created",
  "image.built",
] as const;
export const EVENT_NAMES: Exactly<typeof eventNames, EventName> = eventNames;

export const ACTION_NAMES = Object.keys(FAIL_CLOSED) as ActionName[];

export function isEventName(name: unknown): name is EventName {
  return typeof name === "string" && (EVENT_NAMES as readonly string[]).includes(name);
}
export function isActionName(name: unknown): name is ActionName {
  return typeof name === "string" && Object.hasOwn(FAIL_CLOSED, name);
}
