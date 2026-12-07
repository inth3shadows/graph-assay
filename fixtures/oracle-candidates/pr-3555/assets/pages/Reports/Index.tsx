import { formatTotal } from '../../lib/report-types';

interface Props {
  userDisplayName: number;
  neverDrawn: string;
  total: number;
}

export default function Index({ userDisplayName, total }: Props) {
  return userDisplayName + formatTotal(total);
}
