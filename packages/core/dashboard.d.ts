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
