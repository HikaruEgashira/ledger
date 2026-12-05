export interface DashboardGraph {
  id: string;
  scope: string;
  title: string;
  width: string;
}
export function graphLayout(scopes: string[], layout?: {id:string, width?:string, hidden?:boolean}[]): DashboardGraph[];
export function renderDashboard(options: {
  graphs: (DashboardGraph & {panel: HTMLElement})[];
  cards: readonly object[];
  loaded: boolean;
  data: unknown;
  failed: boolean;
  issueDate: HTMLSelectElement;
  issueUnit: HTMLSelectElement;
  tableArea: HTMLElement;
  status: HTMLElement;
  retry: HTMLElement;
}): void;

export function stageAt(card: object, at: Date): string | null;
export function ledgerMetrics(cards: readonly object[], periods: {start:Date,end:Date,label:string}[]): {open:number,stage:Record<string,number>}[];
export function mountDashboardNavigation(container: HTMLElement): void;

export function inspectChart(panel: HTMLElement, dates: string[], series: [string, string, (number|string|null)[]][],
  unit: string, left: number, right: number, positions?: number[]): void;
