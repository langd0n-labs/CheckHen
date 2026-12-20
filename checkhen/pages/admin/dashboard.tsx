import { instructorLabel } from '@/lib/name-label';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  ArrowLeft,
  GraduationCap,
  Hand,
  Info,
  Plus,
  ThumbsDown,
  ThumbsUp,
  User,
  Users,
} from 'lucide-react';
import { Socket } from 'socket.io-client';
import {
  Affix,
  Alert,
  Anchor,
  Avatar,
  Badge,
  Box,
  Button,
  Card,
  Divider,
  Flex,
  Group,
  Loader,
  Modal,
  Paper,
  ScrollArea,
  Stack,
  Text,
  TextInput,
  Title,
  Tooltip,
  useMantineTheme,
} from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import DashboardChat, { newestFirst } from '@/components/Admin/DashboardChat';
import chatClasses from '@/components/Admin/DashboardChat.module.css';
import ClassSessionManager from '@/components/Admin/ClassSessionManager/ClassSessionManager';
import { StudentProfileModal } from '@/components/Admin/StudentProfileModal';
import jumpClasses from '@/components/ChatJump.module.css';
import { UnderstandingCheck } from '@/components/UnderstandingCheck';
import { EXAM_UNAVAILABLE } from '@/lib/mode';
import { scopedFetch as fetch, selectScope } from '@/lib/scoped-fetch';
import { getSocket } from '@/lib/socket';
import { useChatJump } from '@/lib/use-chat-jump';
import { useCheckhenMode, useDemoMode } from '@/lib/use-mode';

type UserInfo = {
  id: string;
  emailAddresses: Array<{ emailAddress: string }>;
};

type HandRaise = {
  profilePicture: string | null;
  nickname?: string | null;
  id: string;
  name: string;
  email: string;
  raisedAt: string;
  isAcknowledged: boolean;
};

type ChatMessage = {
  fromInstructor?: boolean;
  id: string;
  hidden: boolean;
  hideEventId: string | null;
  userId: string | null;
  message: string;
  anonymousName: string | null;
  createdAt: string;
  user: {
    email: string;
    name?: string | null;
    displayName: string | null;
    namePronunciation: string | null;
    pronouns: string | null;
  };
};

type AttendanceRecord = {
  id: string;
  userId: string;
  anonymousName: string | null;
  joinTime: string;
  user: {
    email: string;
    profilePicture: string | null;
    name?: string | null;
    displayName: string | null;
    namePronunciation: string | null;
    pronouns: string | null;
    bio: string | null;
  };
};

type ExamStatus = {
  exam: { id: string; domains: string[]; thresholdSeconds: number; active: boolean } | null;
  fails: { id: string; userId: string; examId: string; excused: boolean; reason: string | null }[];
  network: {
    active: boolean;
    clients: {
      userId: string;
      connected: boolean;
      disconnectedAt: number | null;
      failed: boolean;
    }[];
    // The access point's connection checks; unhealthy means fails are not being recorded.
    monitor?: { healthy: boolean; error: string | null };
  };
  students: { userId: string; name: string; nickname?: string | null }[];
};

export default function AdminDashboard() {
  const router = useRouter();
  const theme = useMantineTheme();
  const ws = useRef<Socket | null>(null);
  const openModalRef = useRef<(() => void) | null>(null);

  // State variables
  const [user, setUser] = useState<UserInfo>();
  const [currentClassId, setCurrentClassId] = useState<string>('');
  const [currentClass, setCurrentClass] = useState<string>('');
  const [currentClassColor, setCurrentClassColor] = useState<string | null>(null);
  const [dashboardReady, setDashboardReady] = useState(false);
  const [handRaises, setHandRaises] = useState<HandRaise[]>([]);
  const [chatDraft, setChatDraft] = useState('');
  const [messageBoxOpen, setMessageBoxOpen] = useState(false);
  const chatButtonRef = useRef<HTMLButtonElement>(null);
  const chatViewport = useRef<HTMLDivElement>(null);
  const { highlightedId, jump } = useChatJump(currentClassId, chatViewport);
  const closeMessageBox = () => {
    setMessageBoxOpen(false);
    chatButtonRef.current?.focus();
  };
  const chatInputRef = useRef<HTMLInputElement>(null);
  const [sendingChat, setSendingChat] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [attendance, setAttendance] = useState<AttendanceRecord[]>([]);
  const [exam, setExam] = useState<ExamStatus | null>(null);
  const [examDomains, setExamDomains] = useState('');
  const [examThreshold, setExamThreshold] = useState('30');
  const [excuseReasons, setExcuseReasons] = useState<Record<string, string>>({});
  const [examBusy, setExamBusy] = useState(false);
  const [examClock, setExamClock] = useState(Date.now());
  const mode = useCheckhenMode();
  const demo = useDemoMode();
  // Demo mode: simulated student chat for this session, started and stopped here.
  const [chatter, setChatter] = useState(false);
  const chatterRequest = async (body?: { action: 'start' | 'stop' }) => {
    const response = await fetch('/api/demo/chatter', {
      method: body ? 'POST' : 'GET',
      ...(body
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    }).catch(() => null);
    if (!response?.ok) {
      if (body) {
        notifications.show({
          title: 'Error',
          message: 'Could not change the simulated chat. Try again.',
          color: 'red',
        });
      }
      return;
    }
    setChatter((await response.json()).running === true);
  };
  useEffect(() => {
    if (!demo) return;
    void chatterRequest();
    // It stops on its own after ten minutes; keep the button in step.
    const timer = window.setInterval(() => void chatterRequest(), 15000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demo]);
  // Demo mode: restore the seed (as a new demo course) and open its live session.
  const resetDemo = async () => {
    if (
      !window.confirm('Reset the demo to its starting data? Everything done in it is set aside.')
    ) {
      return;
    }
    const response = await fetch('/api/demo/reset', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    if (!response.ok) {
      notifications.show({ message: 'Could not reset the demo', color: 'red' });
      return;
    }
    const { courseId, liveClassId } = await response.json();
    selectScope({ courseId, classId: liveClassId });
    window.location.reload();
  };
  // Bumped when the socket says the understanding check changed.
  const [checkSignal, setCheckSignal] = useState(0);
  // Phones stack the three panels and scroll the page; wider screens use columns.
  const narrow = useMediaQuery('(max-width: 48em)') ?? false;
  const [leftWidth, setLeftWidth] = useState(280);
  const [rightWidth, setRightWidth] = useState(280);
  const [profileEmail, setProfileEmail] = useState<string | null>(null);
  const leftStartX = useRef(0);
  const leftStartWidth = useRef(0);
  const rightStartX = useRef(0);
  const rightStartWidth = useRef(0);

  const onLeftDragStart = (e: React.MouseEvent) => {
    leftStartX.current = e.clientX;
    leftStartWidth.current = leftWidth;
    const onMove = (ev: MouseEvent) => {
      const delta = ev.clientX - leftStartX.current;
      setLeftWidth(Math.max(160, Math.min(600, leftStartWidth.current + delta)));
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  const onRightDragStart = (e: React.MouseEvent) => {
    rightStartX.current = e.clientX;
    rightStartWidth.current = rightWidth;
    const onMove = (ev: MouseEvent) => {
      const delta = rightStartX.current - ev.clientX;
      setRightWidth(Math.max(160, Math.min(600, rightStartWidth.current + delta)));
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  // Fetch user info
  const fetchUser = async () => {
    const response = await fetch('/api/get-user-info');
    const data = await response.json();
    setUser(data.user);
  };

  // Fetch check-ins (attendance)
  const fetchCheckInsData = async () => {
    const response = await fetch('/api/admin/fetch-check-ins');
    if (!response.ok) return;

    const data = await response.json();
    const jsonData = JSON.parse(data.message);
    setAttendance(jsonData);
  };

  const fetchExam = async () => {
    if (!currentClassId) return;
    const response = await fetch('/api/admin/exam');
    if (response.ok) setExam(await response.json());
  };

  const studentName = (userId: string) => {
    const student = exam?.students.find((item) => item.userId === userId);
    return student ? `${student.name}${student.nickname ? ` (${student.nickname})` : ''}` : userId;
  };
  // Fails from ended or earlier exams stay listed and excusable.
  const earlierFails = (exam?.fails ?? []).filter(
    (fail) => !(exam?.exam?.active && fail.examId === exam.exam.id)
  );
  const excuseControl = (failId: string, name: string) => (
    <Group gap="xs">
      <TextInput
        size="xs"
        aria-label={`Reason to excuse ${name}`}
        placeholder="Reason"
        value={excuseReasons[failId] || ''}
        onChange={(event) => {
          const value = event.currentTarget.value;
          setExcuseReasons((previous) => ({ ...previous, [failId]: value }));
        }}
      />
      <Button
        size="xs"
        variant="light"
        aria-label={`Excuse ${name}`}
        disabled={!excuseReasons[failId]?.trim()}
        onClick={() => examAction('excuse', { failId, reason: excuseReasons[failId].trim() })}
      >
        Excuse
      </Button>
    </Group>
  );
  const examAction = async (
    action: 'start' | 'stop' | 'excuse',
    values: Record<string, unknown> = {}
  ) => {
    setExamBusy(true);
    try {
      const response = await fetch('/api/admin/exam', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...values }),
      });
      if (!response.ok) {
        const body = await response.json();
        notifications.show({
          title: 'Exam mode',
          message: body.message || 'Exam action failed',
          color: 'red',
        });
      }
      await fetchExam();
    } catch {
      notifications.show({ title: 'Exam mode', message: 'Exam service unavailable', color: 'red' });
    } finally {
      setExamBusy(false);
    }
  };

  // Fetch hand raises
  const fetchHandRaiseData = async () => {
    const response = await fetch('/api/admin/fetch-hand-raise');
    if (!response.ok) {
      setHandRaises([]);
      return;
    }

    const data = await response.json();
    const jsonData = JSON.parse(data.message);

    // Transform the data to match our HandRaise type
    const transformedData = jsonData.map((item: any) => ({
      id: item.id || item.email,
      name: item.name,
      nickname: item.nickname,
      profilePicture: item.profilePicture,
      email: item.email,
      raisedAt: new Date().toISOString(), // You may want to add this field to the API response
      isAcknowledged: item.isAck || false,
    }));

    setHandRaises(transformedData);
  };

  // Acknowledge hand raise
  const ackHandRaise = async (email: string) => {
    const res = await fetch('/api/admin/ack-hand-raise', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });

    if (!res.ok) {
      notifications.show({
        title: 'Error',
        message: 'Could not acknowledge hand raise',
        color: 'red',
      });
      return;
    }
    ws.current?.emit('user-hand-acked', { email, classId: currentClassId });
    fetchHandRaiseData();
  };

  // Rate hand raise
  const rateHandRaise = async (email: string, good: boolean) => {
    const res = await fetch('/api/admin/rate-hand-raise', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, good }),
    });

    if (!res.ok) {
      notifications.show({ title: 'Error', message: 'Could not rate hand raise', color: 'red' });
      return;
    }
    ws.current?.emit('user-hand-acked', { email, classId: currentClassId });
    fetchHandRaiseData();
  };

  // Fetch all chat messages
  const fetchAllChatMessages = async () => {
    const response = await fetch('/api/admin/fetch-all-chat');
    if (!response.ok) return;

    const data = await response.json();
    const jsonData = JSON.parse(data.message);
    setMessages(jsonData);
  };

  const sendInstructorChat = async () => {
    if (!currentClassId || !chatDraft.trim() || sendingChat) return;
    setSendingChat(true);
    try {
      const response = await fetch('/api/admin/send-chat', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: chatDraft }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(typeof data?.message === 'string' && data.message ? data.message : 'Could not send message');
      }
      setChatDraft('');
      closeMessageBox();
      // The message is sent. A failed reload must not look like a failed send.
      void fetchAllChatMessages().catch(() => undefined);
    } catch (error) {
      notifications.show({ title: 'Error', message: error instanceof Error ? error.message : 'Could not send message', color: 'red' });
    } finally {
      setSendingChat(false);
    }
  };

  const hideMessage = async (messageId: string) => {
    const response = await fetch('/api/admin/hide-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId }),
    });
    if (!response.ok)
      notifications.show({ title: 'Error', message: 'Could not hide message', color: 'red' });
    else fetchAllChatMessages();
  };

  const unhideMessage = async (messageId: string) => {
    const response = await fetch('/api/admin/unhide-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId }),
    });
    if (!response.ok)
      notifications.show({ title: 'Error', message: 'Could not restore message', color: 'red' });
    else fetchAllChatMessages();
  };

  const muteStudent = async (userId: string) => {
    const response = await fetch('/api/admin/mute-student', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId }),
    });
    if (!response.ok)
      notifications.show({ title: 'Error', message: 'Could not mute student', color: 'red' });
    else
      notifications.show({
        title: 'Student muted',
        message: 'Chat is disabled for this student until class ends.',
      });
  };

  // Students whose reset is in flight, so a second click sends nothing.
  const [resettingNames, setResettingNames] = useState<string[]>([]);
  const resetChatName = async (userId: string) => {
    if (resettingNames.includes(userId)) return;
    setResettingNames((ids) => [...ids, userId]);
    try {
      const response = await fetch('/api/admin/reset-chat-name', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
      });
      const data = await response.json().catch(() => ({}));
      // A 4xx is a refusal; anything else may follow a saved reset, so it is unconfirmed.
      if (response.ok && typeof data.anonymousName === 'string' && data.anonymousName.trim()) {
        notifications.show({
          title: 'Chat name reset',
          message: `The student is now ${data.anonymousName}, on their earlier messages too.`,
        });
      } else if (response.status >= 400 && response.status < 500) {
        notifications.show({
          title: 'Error',
          message: data.message || 'Could not reset the chat name',
          color: 'red',
        });
      } else {
        throw new Error('Unconfirmed reset');
      }
    } catch {
      // The reset may have been saved before the connection failed: show the chat as
      // it is now instead of guessing.
      notifications.show({
        title: 'Reset not confirmed',
        message: 'Could not confirm the reset. Check the name in the chat.',
        color: 'yellow',
      });
      fetchAllChatMessages();
    } finally {
      setResettingNames((ids) => ids.filter((id) => id !== userId));
    }
  };

  const projectionTicket = async (): Promise<string | null> => {
    const response = await fetch('/api/admin/projection-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    if (!response.ok) {
      notifications.show({ title: 'Error', message: 'Could not open projection', color: 'red' });
      return null;
    }
    return (await response.json()).ticket;
  };

  /** Demo mode: the sample Slidev lecture, with this session's chat on its slides. */
  const openDemoLecture = async () => {
    const target = window.open('about:blank', '_blank');
    const ticket = await projectionTicket();
    if (!ticket) {
      target?.close();
      return;
    }
    if (!target) {
      notifications.show({
        title: 'Pop-up blocked',
        message: 'Allow a new window for the demo lecture.',
        color: 'red',
      });
      return;
    }
    target.opener = null;
    target.location.href = `/deck/?ticket=${encodeURIComponent(ticket)}`;
  };

  const openProjection = async () => {
    const target = window.open('about:blank', '_blank');
    const ticket = await projectionTicket();
    if (!ticket) {
      target?.close();
      return;
    }
    if (!target) {
      notifications.show({
        title: 'Pop-up blocked',
        message: 'Allow a new window for projection.',
        color: 'red',
      });
      return;
    }
    target.opener = null;
    target.location.href = `/projection?ticket=${encodeURIComponent(ticket)}`;
  };

  const copySlidevTicket = async () => {
    const ticket = await projectionTicket();
    if (!ticket) return;
    await navigator.clipboard.writeText(ticket);
    notifications.show({
      title: 'Slidev token copied',
      message: 'Paste it into the sample deck URL as the ticket parameter.',
    });
  };

  // Every open projection window and deck stops showing chat; new links still work.
  const revokeProjectionLinks = async () => {
    if (!window.confirm('Stop every open projection window and deck from showing chat?')) return;
    const response = await fetch('/api/admin/revoke-projection', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    notifications.show(
      response.ok
        ? { title: 'Projection links revoked', message: 'Open the projection again to show chat.' }
        : { title: 'Error', message: 'Could not revoke projection links', color: 'red' }
    );
  };

  // Initial setup
  useEffect(() => {
    fetchUser();
    fetchCheckInsData();
    fetchHandRaiseData();
    fetchAllChatMessages();

    const _interval = setInterval(() => {
      fetchCheckInsData();
      fetchHandRaiseData();
      fetchAllChatMessages();
    }, 10000);

    return () => clearInterval(_interval);
  }, []);

  useEffect(() => {
    setExam(null);
    if (!currentClassId) return;
    fetchExam();
    const timer = window.setInterval(() => {
      setExamClock(Date.now());
      fetchExam();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [currentClassId]);

  // WebSocket setup
  useEffect(() => {
    if (!user || !currentClassId) return;

    const classId = currentClassId;
    ws.current = getSocket(classId);

    ws.current?.on('user-hand-update', () => {
      fetchHandRaiseData();
    });

    ws.current?.on('chat-jump', jump);
    ws.current?.on('fetch-messages', () => {
      fetchAllChatMessages();
    });

    const checkChanged = () => setCheckSignal((value) => value + 1);
    ws.current?.on('check-update', checkChanged);
    ws.current?.on('check-answer', checkChanged);
    ws.current?.on('exam-status-update', fetchExam);

    return () => {
      ws.current?.off('user-hand-update');
      ws.current?.off('fetch-messages');
      ws.current?.off('chat-jump', jump);
      ws.current?.off('check-update', checkChanged);
      ws.current?.off('check-answer', checkChanged);
      ws.current?.off('exam-status-update', fetchExam);
      ws.current?.disconnect();
    };
  }, [user, currentClassId, jump]);

  const messageClassButton = (
    <Button ref={chatButtonRef} onClick={() => setMessageBoxOpen(true)} disabled={!currentClassId}>
      Message class
    </Button>
  );

  return (
    <Box
      style={{
        height: narrow ? undefined : '100vh',
        minHeight: '100vh',
        // Room for the floating Message class button below the last row.
        paddingBottom: narrow && currentClassId ? 64 : undefined,
        // When the session panel grows (an open check, an exam), the page scrolls
        // instead of squeezing the three columns below it.
        overflowY: narrow ? undefined : 'auto',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* Header */}
      <Paper
        p="md"
        shadow="sm"
        withBorder
        style={{
          borderRadius: 0,
          ...(narrow ? {} : { position: 'sticky', top: 0, zIndex: 100, flexShrink: 0 }),
        }}
      >
        <Group justify="space-between">
          <Group>
            <Box
              style={{
                width: 40,
                height: 40,
                borderRadius: '50%',
                backgroundColor: theme.colors.buBlue[5],
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GraduationCap size={20} color="white" />
            </Box>
            <div>
              <Title order={3}>CheckHen</Title>
              <Text size="sm" c="dimmed">
                Instructor View
              </Text>
            </div>
          </Group>
          <Group gap="xs">
            {!narrow && messageClassButton}
            <Button
              variant="subtle"
              color="gray"
              leftSection={<User size={16} />}
              onClick={() => router.push('/profile')}
            >
              My Profile
            </Button>
            <Button
              variant="subtle"
              color="gray"
              component={Link}
              href="/help/instructor#dashboard"
            >
              Help
            </Button>
            {demo && (
              <Button variant="subtle" onClick={openDemoLecture}>
                Open demo lecture
              </Button>
            )}
            {demo && (
              <Button
                variant={chatter ? 'filled' : 'subtle'}
                onClick={() => chatterRequest({ action: chatter ? 'stop' : 'start' })}
              >
                {chatter ? 'Stop simulated chat' : 'Start simulated chat'}
              </Button>
            )}
            {demo && (
              <Button variant="subtle" color="red" onClick={resetDemo}>
                Reset demo
              </Button>
            )}
            {mode === 'hosted' && (
              // Hosted mode has no access point: attendance is taken by roll call.
              <Button variant="light" onClick={() => router.push('/admin/call?roll-call')}>
                Roll call
              </Button>
            )}
            <Button variant="light" onClick={() => router.push('/admin/call')}>
              Cold call
            </Button>
            <Button variant="light" onClick={() => router.push('/admin/course')}>
              Course record
            </Button>
            <Button variant="light" onClick={() => router.push('/admin/analytics')}>
              Analytics
            </Button>
          </Group>
        </Group>
      </Paper>

      {narrow && currentClassId && (
        <Affix position={{ bottom: 16, right: 16 }} zIndex={150}>
          {messageClassButton}
        </Affix>
      )}
      <Modal
        opened={messageBoxOpen}
        onClose={closeMessageBox}
        title="Message class"
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void sendInstructorChat();
          }}
        >
          <Stack>
            <TextInput
              ref={chatInputRef}
              data-autofocus
              label="Message as Instructor"
              value={chatDraft}
              onChange={(event) => setChatDraft(event.currentTarget.value)}
              maxLength={1000}
              disabled={!currentClassId}
              readOnly={sendingChat}
            />
            <Group justify="end">
              <Button variant="default" onClick={closeMessageBox}>
                Cancel
              </Button>
              <Button
                type="submit"
                loading={sendingChat}
                disabled={!currentClassId || !chatDraft.trim()}
              >
                Send
              </Button>
            </Group>
          </Stack>
        </form>
      </Modal>

      {/* Session Manager & Stats Bar */}
      <Paper
        p="md"
        shadow="xs"
        withBorder
        style={{
          borderRadius: 0,
          borderLeft: currentClassColor ? `4px solid ${currentClassColor}` : undefined,
        }}
      >
        <Stack gap="md">
          <ClassSessionManager
            currentClass={currentClass}
            setCurrentClass={setCurrentClass}
            currentClassId={currentClassId}
            setCurrentClassId={setCurrentClassId}
            onClassColor={(color) => setCurrentClassColor(color)}
            onOpenModal={(openFn) => {
              openModalRef.current = openFn;
            }}
            onReady={() => setDashboardReady(true)}
          />

          {currentClass && (
            <>
              <Divider />
              <Group gap="xl">
                {/* Attendance */}
                <Group gap="xs">
                  <Users size={20} color={theme.colors.buBlue[5]} />
                  <div>
                    <Text size="xs" c="dimmed">
                      Attendance
                    </Text>
                    <Text size="lg" fw={700}>
                      {attendance.length} students
                    </Text>
                  </div>
                </Group>
              </Group>
              <Divider />
              <UnderstandingCheck refreshSignal={checkSignal} />
              <Divider />
              <Stack gap="xs">
                <Group justify="space-between">
                  <Group gap="xs">
                    <Text fw={600}>Exam mode</Text>
                    <Anchor component={Link} href="/help/instructor#exam-mode" size="sm">
                      How exam mode works
                    </Anchor>
                  </Group>
                  {exam?.exam?.active && <Badge color="red">Active</Badge>}
                </Group>
                {mode === 'hosted' ? (
                  <Text size="sm" c="dimmed">
                    {EXAM_UNAVAILABLE}
                  </Text>
                ) : exam?.exam?.active ? (
                  <>
                    <Text size="sm">Allowed: {exam.exam.domains.join(', ')}</Text>
                    {exam.network.monitor?.healthy === false && (
                      <Alert color="red" title="Connection checks have stopped">
                        The access point is not checking student connections, so automatic fails are
                        not being recorded. Check the access point laptop.
                      </Alert>
                    )}
                    <Group gap="xs">
                      {exam.network.clients.map((client) => {
                        // Each drop is its own fail; an open one outranks excused ones.
                        const own = exam.fails.filter(
                          (item) => item.userId === client.userId && item.examId === exam.exam?.id
                        );
                        const opens = own.filter((item) => !item.excused);
                        const open = opens[0];
                        const excused = own.filter((item) => item.excused).length;
                        const name = studentName(client.userId);
                        const seconds =
                          client.disconnectedAt === null
                            ? 0
                            : Math.max(0, Math.floor(examClock / 1000 - client.disconnectedAt));
                        return (
                          <Group key={client.userId} gap="xs">
                            <Text size="sm">{name}</Text>
                            <Badge color={open ? 'red' : client.connected ? 'green' : 'yellow'}>
                              {open
                                ? opens.length > 1
                                  ? `Failed ×${opens.length}`
                                  : 'Failed'
                                : client.connected
                                  ? 'Connected'
                                  : `Disconnected ${seconds}s`}
                            </Badge>
                            {excused > 0 && (
                              <Badge color="gray" variant="light">
                                {excused > 1 ? `Excused ×${excused}` : 'Excused'}
                              </Badge>
                            )}
                            {open && excuseControl(open.id, name)}
                          </Group>
                        );
                      })}
                    </Group>
                    <Button
                      size="xs"
                      color="red"
                      loading={examBusy}
                      onClick={() => examAction('stop')}
                    >
                      End exam
                    </Button>
                  </>
                ) : (
                  <Group align="end">
                    <TextInput
                      label="Allowed domains"
                      placeholder="exam.example.edu, files.example.edu"
                      value={examDomains}
                      onChange={(event) => setExamDomains(event.currentTarget.value)}
                    />
                    <TextInput
                      label="Disconnect limit (seconds)"
                      type="number"
                      min={10}
                      max={3600}
                      value={examThreshold}
                      onChange={(event) => setExamThreshold(event.currentTarget.value)}
                      style={{ width: 190 }}
                    />
                    <Button
                      size="xs"
                      loading={examBusy}
                      onClick={() => {
                        const domains = examDomains
                          .split(',')
                          .map((value) => value.trim())
                          .filter(Boolean);
                        // Exam mode restricts the whole class network; never start it by accident.
                        if (
                          !window.confirm(
                            `Start exam mode? Students can reach only: ${domains.join(', ') || '(none)'}. ` +
                              `A disconnect longer than ${examThreshold} seconds fails automatically.`
                          )
                        )
                          return;
                        examAction('start', { domains, thresholdSeconds: Number(examThreshold) });
                      }}
                    >
                      Start exam
                    </Button>
                  </Group>
                )}
                {earlierFails.length > 0 && (
                  <Stack gap={4}>
                    <Text size="sm" fw={600}>
                      {exam?.exam?.active ? 'Earlier exam fails' : 'Exam fails'}
                    </Text>
                    {earlierFails.map((fail) => (
                      <Group key={fail.id} gap="xs">
                        <Text size="sm">{studentName(fail.userId)}</Text>
                        <Badge color={fail.excused ? 'gray' : 'red'}>
                          {fail.excused ? 'Excused' : 'Failed'}
                        </Badge>
                        {!fail.excused && excuseControl(fail.id, studentName(fail.userId))}
                      </Group>
                    ))}
                  </Stack>
                )}
              </Stack>
            </>
          )}
        </Stack>
      </Paper>

      {/* Main Content */}
      {!dashboardReady ? (
        /* Loading — wait for ClassSessionManager to finish its first fetch */
        <Box style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Loader size="lg" />
        </Box>
      ) : !currentClass ? (
        /* Lobby - no active class */
        <Box
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: `linear-gradient(135deg, ${theme.colors.buBlue[0]} 0%, ${theme.colors.warmRed[0]} 100%)`,
          }}
        >
          <Card
            shadow="lg"
            padding="xl"
            radius="md"
            style={{ maxWidth: 480, width: '100%', textAlign: 'center' }}
          >
            <Stack align="center" gap="lg">
              <Box
                style={{
                  width: 80,
                  height: 80,
                  borderRadius: '50%',
                  backgroundColor: theme.colors.gray[1],
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <Users size={40} color={theme.colors.gray[5]} />
              </Box>
              <div>
                <Title order={2} mb="xs">
                  No Active Class
                </Title>
                <Text c="dimmed" size="md">
                  Start a new class session so students can check in and participate.
                </Text>
              </div>
              <Button
                size="lg"
                leftSection={<Plus size={20} />}
                onClick={() => openModalRef.current?.()}
              >
                Create New Session
              </Button>
            </Stack>
          </Card>
        </Box>
      ) : (
        /* 3 Column Layout - active class */
        <Flex
          style={{
            flex: narrow ? 1 : '1 0 480px',
            overflow: narrow ? 'visible' : 'hidden',
          }}
          direction={narrow ? 'column' : 'row'}
        >
          {/* Left Column - Hand Raises */}
          <Box
            style={{
              width: narrow ? '100%' : leftWidth,
              flexShrink: 0,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <Paper p="md" shadow="xs" withBorder style={{ borderRadius: 0 }}>
              <Group gap="xs">
                <Hand size={20} color={theme.colors.warning[5]} />
                <Title order={4}>Hands Raised ({handRaises.length})</Title>
              </Group>
            </Paper>

            <ScrollArea style={narrow ? {} : { flex: 1 }} p="md">
              <Stack gap="sm">
                {handRaises.length === 0 ? (
                  <Text size="sm" c="dimmed" ta="center" mt="xl">
                    No raised hands
                  </Text>
                ) : (
                  handRaises.map((raise) => (
                    <Card key={raise.id} padding="sm">
                      <Stack gap="xs">
                        <Group justify="space-between">
                          <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
                            <Avatar src={raise.profilePicture} size={36} radius="50%" />
                            <Text
                              size="sm"
                              fw={600}
                              style={{ cursor: 'pointer', textDecoration: 'underline' }}
                              onClick={() => setProfileEmail(raise.email)}
                            >
                              {raise.name}{raise.nickname && <Text span c="dimmed"> ({raise.nickname})</Text>}
                            </Text>
                          </Group>
                          <Text size="xs" c="dimmed">
                            {new Date(raise.raisedAt).toLocaleTimeString()}
                          </Text>
                        </Group>

                        <Group gap="xs" mt="xs" wrap="wrap">
                          {!raise.isAcknowledged ? (
                            <Button
                              size="xs"
                              variant="light"
                              fullWidth
                              onClick={() => ackHandRaise(raise.email)}
                            >
                              Acknowledge
                            </Button>
                          ) : (
                            <>
                              <Button
                                size="xs"
                                variant="light"
                                color="successGreen"
                                style={{ flex: 1 }}
                                leftSection={<ThumbsUp size={14} />}
                                onClick={() => rateHandRaise(raise.email, true)}
                              >
                                Helpful
                              </Button>
                              <Button
                                size="xs"
                                variant="light"
                                color="warmRed"
                                style={{ flex: 1 }}
                                leftSection={<ThumbsDown size={14} />}
                                onClick={() => rateHandRaise(raise.email, false)}
                              >
                                Not Now
                              </Button>
                            </>
                          )}
                        </Group>
                      </Stack>
                    </Card>
                  ))
                )}
              </Stack>
            </ScrollArea>
          </Box>

          {/* Left drag handle */}
          <Box
            onMouseDown={onLeftDragStart}
            style={{
              ...(narrow ? { display: 'none' } : {}),
              width: 5,
              flexShrink: 0,
              cursor: 'col-resize',
              background: theme.colors.gray[3],
              transition: 'background 0.15s',
              zIndex: 1,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = theme.colors.buBlue[4];
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = theme.colors.gray[3];
            }}
          />

          {/* Center Column - De-anonymized Chat */}
          <Box style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
            <Paper p="md" shadow="xs" withBorder style={{ borderRadius: 0 }}>
              <Group justify="space-between">
                <Title order={4}>Class Discussion</Title>
                <Group gap="xs">
                  <Button
                    size="xs"
                    variant="light"
                    onClick={openProjection}
                    disabled={!currentClassId}
                  >
                    Project chat
                  </Button>
                  <Button
                    size="xs"
                    variant="subtle"
                    onClick={copySlidevTicket}
                    disabled={!currentClassId}
                  >
                    Copy Slidev token
                  </Button>
                  <Button
                    size="xs"
                    variant="subtle"
                    color="red"
                    onClick={revokeProjectionLinks}
                    disabled={!currentClassId}
                  >
                    Revoke projection links
                  </Button>
                  <Anchor component={Link} href="/help/projection" size="xs">
                    What the room sees
                  </Anchor>
                </Group>
              </Group>
              <Text size="sm" c="dimmed">
                De-anonymized view (real names shown)
              </Text>
            </Paper>

            <DashboardChat key={currentClassId} narrow={narrow} viewportRef={chatViewport}>
              <Stack gap="sm">
                {messages.length === 0 ? (
                  <Text size="sm" c="dimmed" ta="center" mt="xl">
                    No messages yet
                  </Text>
                ) : (
                  newestFirst(messages).map((msg) => (
                    <Paper
                      data-message-id={msg.id}
                      data-hidden={msg.hidden}
                      data-chat-highlight={highlightedId === msg.id}
                      className={highlightedId === msg.id ? jumpClasses.highlight : undefined}
                      key={msg.id}
                      p="sm"
                      radius="md"
                      bg={theme.colors.gray[0]}
                    >
                      <Group justify="space-between" mb={4}>
                        <Group gap="xs" style={{ minWidth: 0, maxWidth: '100%' }}>
                          <Text
                            size="24px"
                            fw={600}
                            style={{ cursor: msg.userId ? 'pointer' : 'default', overflowWrap: 'anywhere', minWidth: 0 }}
                            onClick={() => { if (msg.userId) setProfileEmail(msg.user.email); }}
                          >
                            {msg.userId ? instructorLabel(msg.user) : 'Instructor'}
                          </Text>
                          {!msg.fromInstructor && (
                            <Badge size="xs" variant="light" color="gray">
                              as {msg.anonymousName || 'Anonymous'}
                            </Badge>
                          )}
                          {msg.hidden && (
                            <Badge size="xs" color="orange">
                              Hidden
                            </Badge>
                          )}
                        </Group>
                        <Text size="xs" c="dimmed">
                          {new Date(msg.createdAt).toLocaleTimeString()}
                        </Text>
                      </Group>
                      <Group gap={4} mb={4} wrap="wrap">
                        {msg.user.pronouns && (
                          <Badge size="xs" color="violet" variant="light">
                            {msg.user.pronouns}
                          </Badge>
                        )}
                        {msg.user.namePronunciation && (
                          <Badge size="xs" color="cyan" variant="light">
                            {msg.user.namePronunciation}
                          </Badge>
                        )}
                      </Group>
                      <Text className={chatClasses.message}>{msg.message}</Text>
                      <Group gap="xs" mt="xs" wrap="wrap">
                        {!msg.hidden && (
                          <Button
                            size="xs"
                            mih={44}
                            variant="light"
                            aria-label={`Show message from ${msg.userId ? instructorLabel(msg.user) : 'Instructor'} on all screens`}
                            onClick={() =>
                              ws.current?.emit('chat-jump', {
                                classId: currentClassId,
                                messageId: msg.id,
                              })
                            }
                          >
                            Show
                          </Button>
                        )}
                        {msg.hidden ? (
                          <Button
                            size="xs"
                            mih={44}
                            variant="subtle"
                            color="green"
                            onClick={() => unhideMessage(msg.id)}
                          >
                            Unhide
                          </Button>
                        ) : (
                          <Button
                            size="xs"
                            mih={44}
                            variant="subtle"
                            color="orange"
                            onClick={() => hideMessage(msg.id)}
                          >
                            Hide
                          </Button>
                        )}
                        {msg.userId && !msg.fromInstructor && <Button
                          size="xs"
                          mih={44}
                          variant="subtle"
                          color="red"
                          onClick={() => msg.userId && muteStudent(msg.userId)}
                        >
                          Mute student
                        </Button>}
                        {msg.userId && !msg.fromInstructor && <Button
                          size="xs"
                          mih={44}
                          variant="subtle"
                          color="grape"
                          aria-label={`Reset the chat name ${msg.anonymousName || ''} to a made-up name`}
                          loading={resettingNames.includes(msg.userId)}
                          onClick={() => msg.userId && resetChatName(msg.userId)}
                        >
                          Reset name
                        </Button>}
                      </Group>
                    </Paper>
                  ))
                )}
              </Stack>
            </DashboardChat>
          </Box>

          {/* Right drag handle */}
          <Box
            onMouseDown={onRightDragStart}
            style={{
              ...(narrow ? { display: 'none' } : {}),
              width: 5,
              flexShrink: 0,
              cursor: 'col-resize',
              background: theme.colors.gray[3],
              transition: 'background 0.15s',
              zIndex: 1,
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = theme.colors.buBlue[4];
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = theme.colors.gray[3];
            }}
          />

          {/* Right Column - Attendance List */}
          <Box
            style={{
              width: narrow ? '100%' : rightWidth,
              flexShrink: 0,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            <Paper p="md" shadow="xs" withBorder style={{ borderRadius: 0 }}>
              <Group gap={4} align="center" wrap="nowrap">
                <Title order={4}>Present Students</Title>
                <Tooltip
                  label={
                    <Stack gap={2}>
                      <Text size="xs" fw={600}>
                        About check-in time:
                      </Text>
                      <Text size="xs">Shows the student&apos;s most recent entry time.</Text>
                      <Text size="xs">
                        If a student leaves and rejoins, only their latest check-in is reflected.
                      </Text>
                    </Stack>
                  }
                  multiline
                  w={260}
                  withArrow
                >
                  <Info size={14} style={{ cursor: 'pointer', opacity: 0.5 }} />
                </Tooltip>
              </Group>
            </Paper>

            <ScrollArea style={narrow ? {} : { flex: 1 }} p="md">
              <Stack gap="xs">
                {attendance.length === 0 ? (
                  <Text size="sm" c="dimmed" ta="center" mt="xl">
                    No students checked in
                  </Text>
                ) : (
                  attendance.map((record) => (
                    <Paper
                      key={record.id}
                      p="sm"
                      radius="md"
                      bg={theme.colors.gray[0]}
                      style={{ cursor: 'pointer' }}
                      onClick={() => setProfileEmail(record.user.email)}
                    >
                      <Group gap="sm" align="flex-start">
                        <Avatar src={record.user.profilePicture} size={36} radius="50%" />
                        <Box style={{ flex: 1, minWidth: 0 }}>
                          <Text size="sm" fw={600} truncate>
                            {instructorLabel(record.user)}
                          </Text>
                          <Group justify="space-between" mt={2}>
                            <Text size="xs" c="dimmed">
                              {new Date(record.joinTime).toLocaleTimeString()}
                            </Text>
                          </Group>
                          <Group gap={4} mt={4} wrap="wrap">
                            {record.user.pronouns && (
                              <Badge size="xs" color="violet" variant="light">
                                {record.user.pronouns}
                              </Badge>
                            )}
                            {record.user.namePronunciation && (
                              <Badge size="xs" color="cyan" variant="light">
                                {record.user.namePronunciation}
                              </Badge>
                            )}
                          </Group>
                        </Box>
                      </Group>
                    </Paper>
                  ))
                )}
              </Stack>
            </ScrollArea>
          </Box>
        </Flex>
      )}

      <StudentProfileModal email={profileEmail} onClose={() => setProfileEmail(null)} />
    </Box>
  );
}
