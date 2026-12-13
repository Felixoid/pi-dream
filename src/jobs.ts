/** Something running in the background that the session can stop and wait for. */
export interface Job {
	cancel(): void;
	/** Settles once the job has cleaned up after itself; it never rejects. */
	finished: Promise<void>;
}

/** At most one job of a kind per session, such as a dream or a build; a job leaves its slot when it finishes. */
export class JobSlot<T extends Job> {
	#current: T | undefined;

	get current(): T | undefined {
		return this.#current;
	}

	track(job: T): void {
		this.#current = job;
		void job.finished.finally(() => {
			if (this.#current === job) this.#current = undefined;
		});
	}
}

/** Waits for the jobs in these slots, as tests and session shutdown do. */
export async function settled(slots: ReadonlyArray<JobSlot<Job>>): Promise<void> {
	await Promise.all(slots.map((slot) => slot.current?.finished));
}

/** Stops the jobs in these slots and waits until they have cleaned up. */
export async function stopAll(slots: ReadonlyArray<JobSlot<Job>>): Promise<void> {
	for (const slot of slots) slot.current?.cancel();
	await settled(slots);
}
