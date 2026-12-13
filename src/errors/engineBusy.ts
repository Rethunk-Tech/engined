/** Thrown by `EngineRegistry.start` when a model switch would kill requests mid-flight (a warm is not worth that). A distinct class so a caller maps it to 409 without parsing a message. */
export class EngineBusyError extends Error {}
