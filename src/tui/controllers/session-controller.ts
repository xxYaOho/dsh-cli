export interface SessionScopedController {
  resetForSession(): void
  dispose?(): void
}
