/** Thrown when at least one room member has not published an E2EE identity key yet. */
export class RoomKeysNotReadyError extends Error {
  constructor() {
    super('Waiting for all room members to open the chat and publish their encryption keys.');
    this.name = 'RoomKeysNotReadyError';
  }
}
