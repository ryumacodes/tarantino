import { decodeCursorTrajectory } from './cursorTrajectory';

self.onmessage = (event: MessageEvent<string>) => {
  const trajectory = decodeCursorTrajectory(event.data);
  self.postMessage(trajectory, { transfer: [trajectory.frames.channels.buffer] });
};
