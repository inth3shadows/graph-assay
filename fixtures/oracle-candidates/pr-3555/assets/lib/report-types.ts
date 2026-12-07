export interface ReportPayload {
  userDisplayName: number;
  neverDrawn: string;
}

export function formatTotal(total: number): string {
  return String(total);
}
