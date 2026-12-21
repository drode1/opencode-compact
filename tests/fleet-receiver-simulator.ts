/** In-memory transport replacement for the Fleet task receiver; it never opens a network connection. */
export class IsolatedFleetReceiverSimulator {
	readonly received: unknown[] = [];
	readonly assignments: { taskID: string; sessionID: string; prompt: string }[] = [];

	receive(event: unknown) {
		this.received.push(event);
		if (typeof event !== "object" || event === null || Array.isArray(event)) return;
		const value = event as Record<string, unknown>;
		if (
			value.kind === "fleet.task.assignment" &&
			typeof value.taskID === "string" &&
			typeof value.sessionID === "string" &&
			typeof value.prompt === "string"
		) {
			this.assignments.push({ taskID: value.taskID, sessionID: value.sessionID, prompt: value.prompt });
		}
	}
}
