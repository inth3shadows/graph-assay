import { Component } from "react";
export class Boundary extends Component<{ children?: React.ReactNode }> {
  render() { return this.props.children; }
}
