import { runSender } from '@/tasks/sendNotifications/sender';

/** Send the messages that are due, as the sender beside the alert task does. */
export const sendQueued = () =>
  runSender(new AbortController().signal, { once: true });
