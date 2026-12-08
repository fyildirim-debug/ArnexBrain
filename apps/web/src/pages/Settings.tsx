import { PageHead } from '../components';
import { MemoryAiPanel } from './MemoryAiPanel';
import { StoragePanel } from './StoragePanel';

export function Settings() {
  return <><PageHead title={<>Settings<b>.</b></>} meta="Manage how memory works: connection, background scan, activity history and storage." /><MemoryAiPanel /><StoragePanel /></>;
}
