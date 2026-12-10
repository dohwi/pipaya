/**
 * Saves that run one after another in the order they were asked for, so a choice made while an earlier one is still on
 * its way is queued instead of dropped (the model picker used to lock its options while saving, which swallowed a
 * strength picked right after a model). A save that resolves `false` or throws counts as failed, and the saves queued
 * behind it are skipped: they were made on top of a choice that did not stick. `onDrained` is called once nothing is
 * left in the queue, with whether any save since the queue was last empty failed.
 */
export function serialSaves(onDrained: (failed: boolean) => void): (save: () => unknown) => Promise<boolean> {
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let failed = false;
  return (save) => {
    if (pending === 0) failed = false;
    pending++;
    const run = tail.then(async () => {
      if (failed) return false;
      try {
        if ((await save()) === false) failed = true;
      } catch {
        failed = true;
      }
      return !failed;
    });
    tail = run;
    return run.then((ok) => {
      if (--pending === 0) onDrained(failed);
      return ok;
    });
  };
}
