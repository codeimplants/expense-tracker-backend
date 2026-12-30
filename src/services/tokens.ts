import { JOIN_CODE_LETTERS, JOIN_CODE_LENGTH } from '@app/contract';
import { createHash, randomBytes, randomInt } from 'node:crypto';

/** Links carry a random token. Only its hash is stored, so a copy of the database cannot open them. */
export const newToken = () => randomBytes(24).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
/** A group's ID. It is shown to people and typed by them, so it is kept as it is. */
export const newJoinCode = () => Array.from({ length: JOIN_CODE_LENGTH }, () => JOIN_CODE_LETTERS[randomInt(JOIN_CODE_LETTERS.length)]).join('');
