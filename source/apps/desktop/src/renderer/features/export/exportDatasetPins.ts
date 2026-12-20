const pins = new Map<number, {users: number; releaseRequested: boolean}>();

export function pinExportDatasets(...ids: (number | undefined)[]) {
  const retained = new Set(ids.filter(id => id !== undefined));
  for (const id of retained) {
    const entry = pins.get(id) ?? {users: 0, releaseRequested: false};
    entry.users++;
    pins.set(id, entry);
  }

  return () => {
    for (const id of retained) {
      const entry = pins.get(id)!;
      if (--entry.users === 0) {
        pins.delete(id);
        if (entry.releaseRequested) window.replaymod?.releaseNativeDataset(id);
      }
    }
    retained.clear();
  };
}

export function releaseExportableDataset(id: number) {
  const entry = pins.get(id);
  if (entry) entry.releaseRequested = true;
  else window.replaymod?.releaseNativeDataset(id);
}
