import { Component, type ReactNode } from "react";

/** Draws its children anew after an error when `again` says there is something to leave out, else `instead`; without either the error goes on. */
export default class Guard extends Component<{ children: ReactNode; onError?: () => void; again?: () => boolean; instead?: ReactNode }, { error: unknown; failed: boolean }> {
  override state = { error: null as unknown, failed: false };
  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }
  override componentDidCatch() {
    if (!this.props.again?.()) return;
    this.props.onError?.();
    this.setState({ error: null, failed: false });
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.again?.()) return null;
    if (this.props.instead !== undefined) return this.props.instead;
    throw this.state.error;
  }
}
