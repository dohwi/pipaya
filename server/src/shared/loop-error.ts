/** Loop reasons are also stored in transcripts. Recognize only the server's exact messages, not provider errors. */
export function loopError(reason?: string | null) {
	if (!reason) return;
	const calls = /^Stopped: the same tool call was repeated (\d+) times in a row\.$/.exec(reason);
	if (calls) return { kind: "calls", n: Number(calls[1]) } as const;
	const errors = /^Stopped: the same tool error repeated (\d+) times in a row\.$/.exec(reason);
	if (errors) return { kind: "errors", n: Number(errors[1]) } as const;
	const cycle = /^Stopped: detected a repeating ([23])-step tool call cycle \(3 times in a row\)\.$/.exec(reason);
	if (cycle) return { kind: "cycle", n: Number(cycle[1]) } as const;
}
