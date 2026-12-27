import type { Tool } from '../core/install';

/** An expected dead end, shown to the user as is. */
export class UserError extends Error {}

/** A dead end that installing or logging in to a tool gets the user out of. */
export class NeedsTool extends UserError {
  constructor(
    message: string,
    readonly tool: Tool,
    readonly action: 'install' | 'login' = 'install',
  ) {
    super(message);
  }
}
