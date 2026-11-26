/** Signal names (the same list as Node's `NodeJS.Signals`, so @types/node is not required). */
export type SignalName =
  | 'SIGABRT' | 'SIGALRM' | 'SIGBUS' | 'SIGCHLD' | 'SIGCONT' | 'SIGFPE' | 'SIGHUP' | 'SIGILL'
  | 'SIGINT' | 'SIGIO' | 'SIGIOT' | 'SIGKILL' | 'SIGPIPE' | 'SIGPOLL' | 'SIGPROF' | 'SIGPWR'
  | 'SIGQUIT' | 'SIGSEGV' | 'SIGSTKFLT' | 'SIGSTOP' | 'SIGSYS' | 'SIGTERM' | 'SIGTRAP' | 'SIGTSTP'
  | 'SIGTTIN' | 'SIGTTOU' | 'SIGUNUSED' | 'SIGURG' | 'SIGUSR1' | 'SIGUSR2' | 'SIGVTALRM'
  | 'SIGWINCH' | 'SIGXCPU' | 'SIGXFSZ' | 'SIGBREAK' | 'SIGLOST' | 'SIGINFO';

/** A signal name like `'SIGTERM'` or its number. */
export type Signal = SignalName | number;

export interface EndtreeOptions {
  /** Signal sent to every process in the tree. Default `'SIGTERM'`. */
  signal?: Signal;
  /** Also signal `pid` itself, not just its descendants. Default `true`. */
  includeRoot?: boolean;
  /** Wait until every signalled process has exited before resolving. Default `true`. */
  wait?: boolean;
  /** How long to wait for the tree to exit, in milliseconds. Default `5000`. `Infinity` waits forever. */
  timeout?: number;
  /** When `timeout` passes, send `SIGKILL` to whatever is still running. Default `true`. */
  escalate?: boolean;
}

export interface EndtreeResult {
  /** The pid you passed in. */
  pid: number;
  /** The signal that was sent. */
  signal: Signal;
  /** Every pid the signal was sent to, deepest descendants first. */
  signalled: number[];
  /** Pids found running after `timeout` (including any started meanwhile) that were sent `SIGKILL`. Not sorted. */
  killed: number[];
  /** Pids that had already exited by the time they would have been signalled (including `pid` itself if it was not running). */
  alreadyExited: number[];
}

export interface ProcessNode {
  pid: number;
  ppid: number;
  children: ProcessNode[];
}
