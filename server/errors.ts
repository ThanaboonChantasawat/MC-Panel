/** An error whose message is written for the person using the panel */
export class UserError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export const messageOf = (e: unknown) =>
  e instanceof UserError ? e.message : `Something unexpected went wrong: ${e instanceof Error ? e.message : String(e)}`
