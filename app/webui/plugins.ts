interface DashboardPlugin {
  id: string;
  label: string;
  mount: (root: HTMLElement) => () => void;
}

export function registerDashboardPlugins(plugins: DashboardPlugin[]) {
  let visible = false;
  const updates = plugins.map(plugin => {
    const key = "dashboard.plugin." + plugin.id;
    const label = document.createElement("label");
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = localStorage.getItem(key) === "on";
    label.append(check, " " + plugin.label);
    document.getElementById("plugin-settings")!.append(label);
    let stop: (() => void) | undefined;
    function update() {
      if (visible && check.checked) {
        stop ??= plugin.mount(document.getElementById("dash-plugins")!);
      } else {
        stop?.();
        stop = undefined;
      }
    }
    check.onchange = () => {
      if (check.checked) localStorage.setItem(key, "on");
      else localStorage.removeItem(key);
      update();
    };
    return update;
  });
  return (dashboard: boolean) => {
    visible = dashboard;
    updates.forEach(update => update());
  };
}

export function mountHostAudit(root: HTMLElement) {
  const card = document.createElement("section");
  card.className = "panel host-audit";
  const title = document.createElement("h2");
  title.textContent = "ホスト監査";
  const metrics = document.createElement("dl");
  card.append(title, metrics);
  root.append(card);
  const values = ["観測状態", "観測時刻 (JST)", "メモリ圧力", "ディスク空き"].map(name => {
    const pair = document.createElement("div");
    const term = document.createElement("dt");
    const value = document.createElement("dd");
    term.textContent = name;
    value.textContent = "—";
    pair.append(term, value);
    metrics.append(pair);
    return value;
  });
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  async function refresh() {
    let fields: string[];
    try {
      const response = await fetch("/api/host-health", { cache: "no-store", signal: controller.signal });
      if (!response.ok) throw new Error();
      const sample = await response.json();
      const state = sample?.freshness;
      fields = [
        state === "fresh" ? "最新" : state === "stale" ? "期限切れ" : sample?.time ? "不明" : "観測なし",
        sample?.time ? new Date(sample.time).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }) : "—",
        sample?.pressure === "unknown" ? "不明" : sample?.pressure ?? "—",
        sample?.disk == null ? "—" : sample.disk + "%",
      ];
    } catch {
      fields = ["取得失敗", "—", "—", "—"];
    }
    if (controller.signal.aborted) return;
    values.forEach((value, i) => { value.textContent = fields[i]; });
    timer = setTimeout(refresh, 30_000);
  }
  void refresh();
  return () => {
    controller.abort();
    clearTimeout(timer);
    card.remove();
  };
}
