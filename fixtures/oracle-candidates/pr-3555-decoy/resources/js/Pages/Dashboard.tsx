// resources/js/Pages/Dashboard.tsx
export default function Dashboard({ title }: { title: string }) {
  return <h1>{title}</h1>;
}

export function pageLabel(): string {
  const title = 'Settings';
  return title;
}
