'use strict';

const { built, temporaryDirectory } = require('./raceFixtures');
const { installVscodeMock } = require('./vscodeMock');

function raceSession(t, { reviews, initial, initialPlan, prepare, branch = 'linked', root = '/linked' }) {
    installVscodeMock(temporaryDirectory(t));
    const { ReviewSession } = built('session/reviewSession');
    const { ReviewTransitionCoordinator } = built('services/reviewTransitionCoordinator');
    const noop = () => {};
    const view = { refresh: noop };
    const byId = new Map(reviews.map(review => [review.id, review]));
    let active = initial;
    let plan = initialPlan;
    let base = initial?.baseBranch;
    let preference = base;
    let revision = 0;
    let closes = 0;
    const storage = { getReviewRevision: () => revision, ensureCommentsFileForReview: noop };
    const coordinator = new ReviewTransitionCoordinator(storage);
    const session = new ReviewSession({
        gitService: {
            getCurrentBranch: async () => branch, getSelectedWorktreeRoot: () => root,
            isLocalWorktreeSelected: () => true, getBranches: async () => ['main', branch],
            selectWorktree: async () => {},
        },
        reviewRegistry: {
            getActiveReview: () => active,
            getActiveMode: () => active?.mode ?? initial.mode,
            getReviewById: id => byId.get(id),
            listReviews: () => [...byId.values()],
            findReviewByBranch: name => reviews.find(review => review.branch === name),
            setActiveReview(id) { active = byId.get(id); return Boolean(active); },
            deactivateReview() { active = undefined; closes++; },
            deactivateLocally: noop,
            setPreferredBaseBranch(value) { preference = value; },
            restorePreferredBaseBranch(expected, previous) {
                if (preference === expected) preference = previous;
            },
            updateBranchReviewFallbackCommits: noop,
            reloadFromDisk: noop,
        },
        storageService: storage,
        transitionCoordinator: coordinator,
        changedFilesProvider: {
            getDiffPlan: () => plan,
            getAllFilePaths: () => [],
            prepareRefresh: review => prepare(review, () => revision++),
            applyPreparedState(prepared) { plan = prepared.plan; },
            clear() { plan = undefined; },
        },
        reviewAnchorResolver: { prepare: async () => ({}), applyPreparedState: noop, clear: noop },
        commentController: { setReviewableFiles: noop, loadAllThreads: noop },
        branchSelectorProvider: {
            ...view,
            getSourceBranch: () => base,
            setSourceBranch(value) { base = value; },
            setReviewState({ review }) { if (review?.mode === 'branch') base = review.baseBranch; },
        },
        reviewsProvider: view, reviewCommentsProvider: view, fileDecorationProvider: view,
    });
    t.after(() => session.dispose());
    return {
        session,
        get active() { return active; },
        get plan() { return plan; },
        get base() { return base; },
        get preference() { return preference; },
        get closes() { return closes; },
        delete: id => byId.delete(id),
        select(value) { base = preference = value; return session.handleBaseSelected(); },
    };
}

module.exports = { raceSession };
