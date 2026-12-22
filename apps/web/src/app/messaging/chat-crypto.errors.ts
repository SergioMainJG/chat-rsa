/** Thrown when another room member's identity key changed since it was pinned (TOFU S5). */
export class IdentityKeyChangedError extends Error {
  constructor(readonly changedUserIds: readonly number[]) {
    super('A room member identity key changed and must be trusted before sending.');
    this.name = 'IdentityKeyChangedError';
  }
}

/** Thrown when the server roster's identity key for the current user mismatches this device (F-10). */
export class OwnIdentityKeyMismatchError extends Error {
  constructor() {
    super('Your identity key on the server does not match this device.');
    this.name = 'OwnIdentityKeyMismatchError';
  }
}

/** Thrown when at least one room member has not published an E2EE identity key yet. */
export class RoomKeysNotReadyError extends Error {
  constructor() {
    super('Waiting for all room members to open the chat and publish their encryption keys.');
    this.name = 'RoomKeysNotReadyError';
  }
}
