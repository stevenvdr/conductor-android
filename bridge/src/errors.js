/** An error with the body that the Conductor API uses, so the app shows [message] to the user. */
export class ApiError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}
