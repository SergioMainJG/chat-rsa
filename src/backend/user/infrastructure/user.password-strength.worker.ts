/**
 * Worker entry for `WorkerPasswordStrengthMeter`: scores each password off the main thread, so a
 * slow zxcvbn check never holds back other requests (F-09).
 */
import { passwordStrengthScore } from '../domain/user.value-objects.ts';
import { isStrengthRequest, type StrengthReply } from './user.password-strength.protocol.ts';

declare const self: Worker;

self.addEventListener('message', (event: MessageEvent<unknown>) => {
  const request = event.data;
  if (!isStrengthRequest(request)) {
    return;
  }
  const reply: StrengthReply = {
    id: request.id,
    score: passwordStrengthScore(request.password, request.userInputs),
  };
  // A worker message has no target origin (the rule is for windows).
  // eslint-disable-next-line unicorn/require-post-message-target-origin
  self.postMessage(reply);
});
