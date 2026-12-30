import type { Env } from '../env';
export const reviewerConfig: Partial<Env>;
export function jwks(): Response;
export function reviewerProof(challenge: string, now: number, subject?: string): { id_token: string; credential: object };
