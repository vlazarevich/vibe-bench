export class Conflict extends Error {}
export class NotFound extends Error {}
/** The runner uses another protocol than this dashboard. `runner` is null when it sent something unreadable. */
export class UnsupportedProtocol extends Error {
  constructor(readonly runner: number | null) {
    super('Unsupported runner protocol');
  }
}
