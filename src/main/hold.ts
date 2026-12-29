/** A state that lasts until everyone who asked for it has let go. */
export class Hold {
  private count = 0;

  get active(): boolean {
    return this.count > 0;
  }

  /** Returns the function that lets go. Calling it again does nothing. */
  take(): () => void {
    this.count++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.count--;
    };
  }
}
