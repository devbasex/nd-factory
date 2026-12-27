import { Component, type ReactNode } from "react";
import { rememberRenderFailure } from "../../offline/front-failures.ts";

// 描くときの失敗を囲いの中に留める。React が受け口をクラスだけに用意しているので、この部品だけをクラスで書く

type Props = {
  // 値のどれかが変わったら、失敗を忘れて描き直す（読み直しが済んだ・別の場所へ移った）
  resetKeys: readonly unknown[];
  fallback: (reset: () => void) => ReactNode;
  children: ReactNode;
};

export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  override state = { failed: false };
  private forgetFailure = () => {};

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    this.forgetFailure();
    this.forgetFailure = rememberRenderFailure(error);
  }

  override componentWillUnmount() {
    this.forgetFailure();
  }

  override componentDidUpdate(prev: Props) {
    if (this.state.failed && this.props.resetKeys.some((key, i) => !Object.is(key, prev.resetKeys[i]))) this.reset();
  }

  reset = () => {
    this.forgetFailure();
    this.setState({ failed: false });
  };

  override render() {
    return this.state.failed ? this.props.fallback(this.reset) : this.props.children;
  }
}
