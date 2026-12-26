import { connectDB } from '@/models';
import SendNotificationsTask from '@/tasks/sendNotifications';
import { TaskName } from '@/tasks/types';

jest.mock('@/models', () => ({
  ...jest.requireActual('@/models'),
  connectDB: jest.fn(),
}));

it('stops at once while it still looks for the database', async () => {
  // A database that is away is looked for 30 seconds long.
  jest.mocked(connectDB).mockReturnValue(new Promise(() => {}));
  const running = new SendNotificationsTask(
    { taskName: TaskName.SEND_NOTIFICATIONS },
    false,
  ).execute();
  process.emit('SIGTERM');
  await running;
  expect(connectDB).toHaveBeenCalledTimes(1);
}, 5_000);
