import { Injectable } from '@nestjs/common';
import { ZxcvbnFactory } from '@zxcvbn-ts/core';
import { adjacencyGraphs, dictionary } from '@zxcvbn-ts/language-common';

export const MAX_SCORED_PASSWORD_LENGTH = 32;
export const MIN_PASSWORD_SCORE = 3;

const scorer = new ZxcvbnFactory({
  dictionary: { ...dictionary },
  graphs: adjacencyGraphs,
});

@Injectable()
export class PasswordStrengthService {
  /** Returns true when the password scores >= 3 against zxcvbn with the username as userInput. */
  isStrongEnough(password: string, username: string): boolean {
    const boundedPassword = truncateCodePoints(password, MAX_SCORED_PASSWORD_LENGTH);
    const boundedName = truncateCodePoints(username, MAX_SCORED_PASSWORD_LENGTH);
    const result = scorer.check(boundedPassword, boundedName ? [boundedName] : []);
    return result.score >= MIN_PASSWORD_SCORE;
  }
}

function truncateCodePoints(value: string, maxLength: number): string {
  let out = '';
  let count = 0;
  for (const ch of value) {
    if (count >= maxLength) {
      break;
    }
    out += ch;
    count += 1;
  }
  return out;
}
