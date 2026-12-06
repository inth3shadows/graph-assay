// src/App2.tsx
import { lazy } from 'react';
import { Legend } from 'src/widgets/./Chart';
const Chart = lazy(() => import('src/widgets/./Chart'));
export function App2() { Legend(); return <Chart />; }
