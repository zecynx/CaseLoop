/** Domain error raised by actions, auth, and consumers. */
export class ActionError extends Error {
  constructor(
    public status: number,
    public code: string,
    public issues?: unknown,
  ) {
    super(code);
    this.name = "ActionError";
  }
}
