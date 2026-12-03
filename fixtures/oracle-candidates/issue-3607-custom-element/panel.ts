export class Panel extends HTMLElement { launch(): void {} }
customElements.define('my-panel', Panel);
declare global { interface HTMLElementTagNameMap { 'my-panel': Panel } }
