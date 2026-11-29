export type RequestResult = 'applied' | 'failed' | 'superseded';
export type RefreshResult = RequestResult | 'wait';

type RefreshTask<T> = (work: Ownership<T>) => Promise<RefreshResult>;

/** One right to publish; abort also releases callers waiting on external I/O. */
export class Ownership<T> {
    private readonly controller = new AbortController();
    targetReviewId?: string;

    constructor(public intent?: T, readonly revision?: number) {}

    get signal(): AbortSignal { return this.controller.signal; }
    get current(): boolean { return !this.signal.aborted; }

    revoke(): void { this.controller.abort(); }

    async delay(ms: number): Promise<void> {
        if (!this.current) return;
        await new Promise<void>(resolve => {
            const finish = (): void => {
                clearTimeout(timer);
                this.signal.removeEventListener('abort', finish);
                resolve();
            };
            const timer = setTimeout(finish, ms);
            this.signal.addEventListener('abort', finish, { once: true });
        });
    }
}

interface Refresh<T> {
    readonly key: string;
    readonly revision: number;
    readonly task: RefreshTask<T>;
    readonly intent?: T;
    readonly complete: (result: RefreshResult) => void;
    readonly serialize: boolean;
    timer?: ReturnType<typeof setTimeout>;
    ready: boolean;
    woken?: boolean;
}

/** Serial publication: one explicit owner, otherwise one coalesced refresh. */
export class RequestScheduler<T> {
    private requests = new AbortController();
    private active?: Ownership<T>;
    private running?: { readonly work: Ownership<T>; readonly refresh: Refresh<T> };
    private readonly queued = new Map<string, Refresh<T>>();
    private readonly physicalReads = new Set<string>();
    private revision = 0;
    private closed = false;

    get disposed(): boolean { return this.closed; }
    get request(): Ownership<T> | undefined { return this.active; }
    get owner(): Ownership<T> | undefined { return this.active ?? this.running?.work; }

    /** A modal confirmation is valid only until the next explicit request. */
    async confirm(ask: () => Promise<boolean>, task: (work: Ownership<T>) => Promise<RequestResult>): Promise<RequestResult> {
        const signal = this.requests.signal;
        const accepted = await this.untilRevoked(signal, ask).catch(() => false);
        if (signal.aborted) return 'superseded';
        return accepted === true ? this.run(undefined, task) : 'failed';
    }

    run(intent: T | undefined, task: (work: Ownership<T>) => Promise<RequestResult>): Promise<RequestResult> {
        if (this.closed) return Promise.resolve('superseded');
        this.requests.abort();
        this.requests = new AbortController();
        this.active?.revoke();
        this.preemptRefresh();
        const work = new Ownership(intent);
        this.active = work;
        return this.untilRevoked(work.signal, () => task(work)).catch(() => 'failed' as const).finally(() => {
            if (this.active === work) {
                this.active = undefined;
                work.revoke();
                this.drain();
            }
        });
    }

    private async untilRevoked<R>(signal: AbortSignal, run: () => Promise<R>): Promise<R | 'superseded'> {
        if (signal.aborted) return 'superseded';
        let revoke!: () => void;
        const revoked = new Promise<'superseded'>(resolve => { revoke = () => resolve('superseded'); });
        signal.addEventListener('abort', revoke, { once: true });
        try {
            return await Promise.race([revoked, run()]);
        } finally {
            signal.removeEventListener('abort', revoke);
        }
    }

    enqueue(
        key: string,
        task: RefreshTask<T>,
        { delay = 0, intent, serialize = false }: { delay?: number; intent?: T; serialize?: boolean } = {}
    ): Promise<RefreshResult> {
        if (this.closed) return Promise.resolve('superseded');
        const previous = this.queued.get(key);
        const running = this.running?.refresh.key === key ? this.running : undefined;
        clearTimeout(previous?.timer);
        previous?.complete('superseded');
        if (running) this.preemptRefresh(false);
        let complete!: Refresh<T>['complete'];
        const result = new Promise<RefreshResult>(resolve => { complete = resolve; });
        const refresh: Refresh<T> = {
            key, revision: ++this.revision, task, intent, complete, serialize, ready: !delay,
        };
        this.queued.set(key, refresh);
        if (delay) {
            refresh.timer = setTimeout(() => {
                refresh.timer = undefined;
                refresh.ready = true;
                this.drain();
            }, delay);
        }
        this.drain();
        return result;
    }

    /** Whether refresh work whose key starts with `prefix` is queued or running. */
    hasPending(prefix: string): boolean {
        return [...this.queued.keys()].some(key => key.startsWith(prefix))
            || (this.running?.refresh.key.startsWith(prefix) ?? false);
    }

    refreshIntent(key: string): T | undefined {
        return this.queued.get(key)?.intent ?? (this.running?.refresh.key === key ? this.running.work.intent : undefined);
    }

    /** Drop an older refresh whose purpose has been replaced. */
    discard(key: string): void {
        const queued = this.queued.get(key);
        clearTimeout(queued?.timer);
        queued?.complete('superseded');
        this.queued.delete(key);
        if (this.running?.refresh.key === key) this.preemptRefresh(false);
    }

    revokeRequest(): void {
        this.active?.revoke();
        this.active = undefined;
    }

    /** Supersede a refresh whose assumptions changed without revoking a request. */
    invalidateRefresh({ requeue = true }: { requeue?: boolean } = {}): void {
        this.preemptRefresh(requeue);
    }

    wake(key: string): void {
        if (this.running?.refresh.key === key) this.running.refresh.woken = true;
        const refresh = this.queued.get(key);
        if (refresh && !refresh.timer) {
            refresh.ready = true;
            this.drain();
        }
    }

    dispose(): void {
        this.closed = true;
        this.requests.abort();
        this.active?.revoke();
        this.running?.work.revoke();
        this.running?.refresh.complete('superseded');
        this.active = undefined;
        this.running = undefined;
        for (const refresh of this.queued.values()) {
            clearTimeout(refresh.timer);
            refresh.complete('superseded');
        }
        this.queued.clear();
        this.physicalReads.clear();
    }

    private preemptRefresh(requeue = true): void {
        if (!this.running) return;
        const { work, refresh } = this.running;
        this.running = undefined;
        work.revoke();
        refresh.complete('superseded');
        if (requeue) this.queued.set(refresh.key, refresh);
    }

    private drain(): void {
        if (this.closed || this.active || this.running) return;
        const refresh = [...this.queued.values()].find(candidate => candidate.ready && !this.physicalReads.has(candidate.key));
        if (!refresh) return;
        this.queued.delete(refresh.key);
        refresh.woken = false;
        const work = new Ownership(refresh.intent, refresh.revision);
        this.running = { work, refresh };
        void this.untilRevoked(work.signal, async () => {
            if (!refresh.serialize) return refresh.task(work);
            // Revocation releases the scheduler, but the physical read can
            // still be in flight. A newer notice waits without blocking other keys.
            this.physicalReads.add(refresh.key);
            try {
                return await refresh.task(work);
            } finally {
                this.physicalReads.delete(refresh.key);
                this.drain();
            }
        }).then(result => {
            refresh.complete(result);
            if (this.running?.work !== work) return;
            this.running = undefined;
            work.revoke();
            if (result === 'wait') {
                refresh.ready = Boolean(refresh.woken);
                refresh.timer = undefined;
                this.queued.set(refresh.key, refresh);
            }
            this.drain();
        }, () => {
            refresh.complete('failed');
            if (this.running?.work === work) {
                this.running = undefined;
                work.revoke();
                this.drain();
            }
        });
    }
}
