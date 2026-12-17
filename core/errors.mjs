export class AutomationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
