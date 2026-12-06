export const traeCreditEndpoint: string;
export function sanitizeTraeCredits(raw: any): any;
export function queryTraeCredits(io?: {
  enabled?: boolean;
  readFile?: (...args: any[]) => Promise<any>;
  codec?: (...args: any[]) => Promise<any>;
  fetch?: (...args: any[]) => Promise<Response>;
}): Promise<any>;
