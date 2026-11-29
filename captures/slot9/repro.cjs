const { installVscodeMock, vscode } = require('../../test/helpers/vscodeMock');
installVscodeMock(process.cwd());
const { BranchSelectorWebviewProvider: Selector } = require('./build/views/branchSelectorWebviewProvider');
const { GitService } = require('./build/git/gitService');
function selector(git) {
    let message;
    const warnings = [], posts = [];
    vscode.window.showWarningMessage = async x => { warnings.push(x); };
    const selector = new Selector(vscode.Uri.file(process.cwd()), git, {getActiveReview() {}, getActiveMode() {return 'branch'}, getPreferredBaseBranch() {return 'main'}});
    selector.resolveWebviewView({webview:{asWebviewUri: uri=>uri, onDidReceiveMessage: cb=>message=cb, postMessage: async x=>{posts.push(x);return true;}}});
    return {send: type=>message({type}),warnings,posts};
}
(async()=>{
    let fail = false;
    const git = {listWorktrees: async()=>{if(fail) throw Error('worktrees unavailable'); return [{root:'/local', isLocal:true}]},getSelectedWorktreeRoot:()=>'/local', getBranches:async()=>['main']};
    let s = selector(git);
    for (const down of [true,false,true]) {fail=down; await s.send('refreshWorktrees');}
    console.log('worktrees fail/succeed/fail:', s.warnings.length, 'warning(s),', s.posts.length, 'successful post(s)');
    s = selector(git);
    for(const type of ['refreshWorktrees','refreshBranches','refreshWorktrees']) await s.send(type);
    console.log('worktrees continuously unavailable, branch focus in between:', s.warnings.length, 'worktree warnings');
    s = selector(Object.assign(Object.create(GitService.prototype), {repo:{getBranches:async({remote})=>{if(remote&&fail)throw Error('remote query failed');return [{name:remote?'origin/topic':'main'}]}}}));
    for(const down of [false,true]) {fail=down;await s.send('refreshBranches');}
    console.log('remote query failure:', JSON.stringify(s.posts.map(x=>x.branches)), 'warnings:', s.warnings.length);
})();
