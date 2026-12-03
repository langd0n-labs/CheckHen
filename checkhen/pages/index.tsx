import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  AlertTriangle,
  GraduationCap,
  Hand,
  HelpCircle,
  LayoutDashboard,
  LogOut,
  Pencil,
  Send,
  User,
} from 'lucide-react';
import { signIn, signOut, useSession } from 'next-auth/react';
import { Socket } from 'socket.io-client';
import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Flex,
  Group,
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
import { ChatNameDialog } from '@/components/ChatNameDialog';
import jumpClasses from '@/components/ChatJump.module.css';
import { StudentCheck } from '@/components/StudentCheck';
import { takesACourse } from '@/lib/course-roles';
import { scopedFetch as fetch, selectedScope, selectScope } from '@/lib/scoped-fetch';
import { getSocket } from '@/lib/socket';
import { useChatJump } from '@/lib/use-chat-jump';

type UserInfo = {
  id: string;
  emailAddresses: Array<{ emailAddress: string }>;
};

type ChatMessage = {
  id: string;
  message: string;
  anonymousName: string | null;
  createdAt: string;
  isOwn: boolean;
};

export default function HomePage() {
  const { data: session, status } = useSession();
  const isAdmin = (session?.user as any)?.isAdmin === true;
  const router = useRouter();
  const theme = useMantineTheme();
  // Phones get one column: compact controls above the chat.
  const isPhone = useMediaQuery('(max-width: 48em)') ?? false;
  const ws = useRef<Socket | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // State variables
  const [user, setUser] = useState<UserInfo>();
  const [handRaised, setHandRaised] = useState(false);
  const [currentClassId, setCurrentClassId] = useState<string | null>(null);
  const chatViewport = useRef<HTMLDivElement>(null);
  const { highlightedId, active: jumpActive, jump } = useChatJump(currentClassId, chatViewport);
  const newestWaiting = useRef(false);
  const lastMessageId = useRef<string | undefined>(undefined);
  const [currentClassName, setCurrentClassName] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isCheckedIn, setIsCheckedIn] = useState(false);
  // Bumped when the socket says an understanding check opened or closed.
  const [checkSignal, setCheckSignal] = useState(0);
  const [uplinkUnavailable, setUplinkUnavailable] = useState(false);
  const [examState, setExamState] = useState<{
    domains: string[];
    failed: boolean;
    excused: boolean;
  } | null>(null);
  const [checkInResolved, setCheckInResolved] = useState(false);
  const [anonymousName, setAnonymousName] = useState<string | null>(null);
  // Name reads can overlap (socket, poll, after a save) and return out of order. Each
  // carries the session's revision; an older one is ignored. Each reset by the
  // instructor is announced once.
  const nameRevisionRef = useRef(-1);
  const announcedResetsRef = useRef(new Set<string>());
  const [chatNameOpen, setChatNameOpen] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [sendingMessage, setSendingMessage] = useState(false);
  const [classEnded, setClassEnded] = useState(false);
  const prevClassNameRef = useRef('');
  const isCheckedInRef = useRef(false);
  const examActiveRef = useRef(false);

  // Keep ref in sync with isCheckedIn state for use in closures
  useEffect(() => {
    isCheckedInRef.current = isCheckedIn;
  }, [isCheckedIn]);

  // Auto-scroll to bottom on new messages
  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  };

  useEffect(() => {
    const newest = messages.at(-1)?.id;
    const arrived = newest !== lastMessageId.current;
    lastMessageId.current = newest;
    if (jumpActive.current) {
      newestWaiting.current ||= arrived;
    } else {
      scrollToBottom();
    }
  }, [messages, jumpActive]);

  useEffect(() => {
    if (!highlightedId && newestWaiting.current) {
      newestWaiting.current = false;
      scrollToBottom();
    }
  }, [highlightedId]);

  // Send an instructor to the dashboard, unless they also take a course here; then the
  // header links to the courses they instruct.
  const [alsoInstructs, setAlsoInstructs] = useState(false);
  useEffect(() => {
    if (status !== 'authenticated' || router.query.preview === 'true' || !isAdmin) return;
    void takesACourse().then((takes) => {
      if (!takes) router.push('/admin/dashboard');
      else setAlsoInstructs(true);
    });
  }, [status, isAdmin, router]);
  // The dashboard starts with no course selected, not the course this person takes.
  const openDashboard = () => {
    selectScope({});
    router.push('/admin/dashboard');
  };

  // Fetches the current user's information from the backend
  const fetchUser = async () => {
    const response = await fetch('/api/get-user-info');
    const data = await response.json();
    setUser(data.user);
  };

  // Check if user is checked in to the current class
  const checkIfCheckedIn = async () => {
    const response = await fetch('/api/student/fetch-check-in');
    if (response.ok)
      setUplinkUnavailable(!(await fetch('/api/student/re-bind', { method: 'POST', headers: { 'Content-Type': 'application/json' } })).ok);
    setIsCheckedIn(response.ok);
    setCheckInResolved(true);
    return response.ok;
  };

  // Fetch anonymous name
  const fetchAnonymousName = async () => {
    const response = await fetch('/api/student/get-anonymous-name');
    if (!response.ok) return;
    const data = await response.json();
    // A read of an older session state must not replace a newer one.
    if (!Number.isSafeInteger(data.revision) || data.revision < nameRevisionRef.current) return;
    nameRevisionRef.current = data.revision;
    const change: { id: string; reset: boolean } | null = data.nameChange ?? null;
    if (change?.reset && !announcedResetsRef.current.has(change.id)) {
      announcedResetsRef.current.add(change.id);
      notifications.show({
        color: 'yellow',
        title: 'Your chat name changed',
        message: `Your instructor reset your chat name. You are now ${data.anonymousName}.`,
        autoClose: 10000,
      });
    }
    setAnonymousName(data.anonymousName);
  };

  // Fetches the current hand raise status for the user
  const fetchHandRaiseStatus = async () => {
    const response = await fetch('/api/student/fetch-hand-raise');
    setHandRaised(response.ok);
  };

  // Toggles the hand raise status for the user
  const toggleHandRaise = async () => {
    const response = await fetch('/api/student/toggle-vhr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    if (!response.ok) {
      notifications.show({ title: 'Error', message: 'Could not update hand raise', color: 'red' });
      return;
    }

    const data = await response.json();
    setHandRaised(data.status);
    ws.current?.emit('user-hand-update', {
      classId: data.classId,
      isRaised: data.status,
    });
  };

  // Fetches the latest class session details
  const fetchCurrentClass = async () => {
    const response = await fetch('/api/fetch-latest-class');
    if (!response.ok) {
      if (prevClassNameRef.current && isCheckedInRef.current) setClassEnded(true);
      prevClassNameRef.current = '';
      setCurrentClassName('');
      return;
    }
    const data = await response.json();
    const jsonData = JSON.parse(data.message);
    const date = new Date(jsonData.createdAt);
    const endDate = new Date(date.getTime() + jsonData.duration * 60000);

    // If the class has ended, clear the current class name
    if (endDate < new Date()) {
      if (prevClassNameRef.current && isCheckedInRef.current) setClassEnded(true);
      prevClassNameRef.current = '';
      setCurrentClassName('');
      return;
    }

    const formattedDate = date.toLocaleString();

    // Avoid redundant updates if the class ID hasn't changed
    if (jsonData.id === currentClassId) {
      return;
    }

    const newName = `${jsonData.name} - ${formattedDate}`;
    prevClassNameRef.current = newName;
    setCurrentClassId(jsonData.id);
    setCurrentClassName(newName);
  };

  // Fetches all chat messages for the current class
  const fetchAllChatMessages = async () => {
    const response = await fetch('/api/student/fetch-all-chat');
    if (!response.ok) return;

    const data = await response.json();
    const jsonData = JSON.parse(data.message);

    setMessages(jsonData);
  };

  // Sends a new chat message
  const sendChatMessage = async () => {
    if (!chatInput.trim()) return;

    setSendingMessage(true);
    const response = await fetch('/api/student/send-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: chatInput }),
    });
    setSendingMessage(false);

    if (!response.ok) {
      const data = response.status === 403 ? await response.json().catch(() => null) : null;
      notifications.show({
        title: 'Error',
        message: typeof data?.message === 'string' ? data.message : 'Could not send message',
        color: 'red',
      });
      return;
    }

    setChatInput('');
    ws.current?.emit('chat-message-sent', {
      classId: currentClassId,
    });
  };

  const fetchExamState = async () => {
    const response = await fetch('/api/student/exam-status');
    if (!response.ok) return;
    const result = await response.json();
    examActiveRef.current = !!result.exam;
    setExamState(
      result.exam
        ? { domains: result.exam.domains, failed: !!result.fail, excused: !!result.fail?.excused }
        : null
    );
  };

  // Initial setup: one startup request instead of 5+ serial fetches
  useEffect(() => {
    if (status !== 'authenticated') return;

    fetchUser();

    fetch('/api/student/startup')
      .then((r) => r.json())
      .then((d) => {
        if (d.isCheckedIn) {
          fetch('/api/student/re-bind', { method: 'POST', headers: { 'Content-Type': 'application/json' } })
            .then((response) => setUplinkUnavailable(!response.ok))
            .catch(() => setUplinkUnavailable(true));
          setIsCheckedIn(true);
          setCurrentClassId(d.classId);
          const date = d.classId ? new Date() : null; // class name comes from startup
          setCurrentClassName(d.className ?? '');
          setAnonymousName(d.anonymousName);
          // A reset from before this page loaded is not news.
          if (d.nameChangeId) announcedResetsRef.current.add(d.nameChangeId);
          if (Number.isSafeInteger(d.revision) && d.revision >= 0) nameRevisionRef.current = d.revision;
          setHandRaised(d.handRaised);
          setMessages(d.messages);
          prevClassNameRef.current = d.className ?? '';
          isCheckedInRef.current = true;
        } else {
          setIsCheckedIn(false);
          if (d.classId) {
            setCurrentClassId(d.classId);
            setCurrentClassName(d.className ?? '');
          }
        }
        setCheckInResolved(true);
      });

    // Periodically refresh the current class details
    const _interval = setInterval(() => {
      fetchCurrentClass();
    }, 10000);

    return () => clearInterval(_interval);
  }, [status]);

  // Fallback poll for hand raise and exam state when checked in (chat comes via socket)
  useEffect(() => {
    if (!isCheckedIn) return;

    const _dataInterval = setInterval(() => {
      fetch('/api/student/re-bind', { method: 'POST', headers: { 'Content-Type': 'application/json' } })
        .then((response) => setUplinkUnavailable(!response.ok))
        .catch(() => setUplinkUnavailable(true));
      fetchAllChatMessages();
      fetchAnonymousName();
      fetchHandRaiseStatus();
      fetchExamState();
    }, 10000);
    fetchExamState();

    return () => clearInterval(_dataInterval);
  }, [isCheckedIn]);

  // Check out when the browser tab/window is closed
  useEffect(() => {
    if (!isCheckedIn) return;

    const handleUnload = () => {
      const scope = selectedScope();
      if (scope.courseId && scope.classId) {
        const query = new URLSearchParams({ courseId: scope.courseId, classId: scope.classId });
        navigator.sendBeacon('/api/student/check-out?' + query, new Blob(['{}'], { type: 'application/json' }));
      }
    };

    window.addEventListener('beforeunload', handleUnload);
    return () => window.removeEventListener('beforeunload', handleUnload);
  }, [isCheckedIn]);

  // Set up WebSocket connection when user and class ID are available
  useEffect(() => {
    if (!user || !currentClassId) return;

    const classId = currentClassId;
    ws.current = getSocket(classId);
    const heartbeat = () => {
      // Heartbeats are exam evidence only; outside an exam they would just load the agent.
      if (isCheckedInRef.current && examActiveRef.current) ws.current?.emit('exam-heartbeat');
    };
    ws.current?.on('connect', heartbeat);
    heartbeat();
    const heartbeatTimer = window.setInterval(heartbeat, 5000);

    // Listen for updates
    ws.current?.on('check-raised-hands', () => {
      fetchHandRaiseStatus();
    });

    ws.current?.on('chat-jump', jump);
    ws.current?.on('fetch-messages', () => {
      fetchAllChatMessages();
      // A chat name change also refreshes the chat; the instructor may have reset ours.
      if (isCheckedInRef.current) fetchAnonymousName();
    });

    ws.current?.on('exam-status-update', fetchExamState);
    const checkChanged = () => setCheckSignal((value) => value + 1);
    ws.current?.on('check-update', checkChanged);

    // Lower hand immediately when instructor acknowledges it
    ws.current?.on('check-raised-hands', () => {
      fetchHandRaiseStatus();
    });

    return () => {
      window.clearInterval(heartbeatTimer);
      ws.current?.off('connect', heartbeat);
      ws.current?.off('check-raised-hands');
      ws.current?.off('fetch-messages');
      ws.current?.off('chat-jump', jump);
      ws.current?.off('exam-status-update', fetchExamState);
      ws.current?.off('check-update', checkChanged);
    };
  }, [user, currentClassId, jump]);

  // Sign out after marking the student as not present
  const handleSignOut = async () => {
    await fetch('/api/student/check-out', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    signOut({ callbackUrl: '/' });
  };

  // Leave the current class without signing out (logo click)
  const handleLeaveClass = async () => {
    await fetch('/api/student/check-out', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
    router.push('/join');
  };

  // Handle Enter key in chat input
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChatMessage();
    }
  };

  // Show sign-in prompt if not authenticated
  if (status === 'unauthenticated') {
    return (
      <Box
        style={{
          height: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          background: `linear-gradient(135deg, ${theme.colors.buBlue[0]} 0%, ${theme.colors.warmRed[0]} 100%)`,
        }}
      >
        <Card shadow="lg" padding="xl" radius="md" style={{ maxWidth: 400, width: '100%' }}>
          <Stack align="center" gap="md">
            <Box
              style={{
                width: 60,
                height: 60,
                borderRadius: '50%',
                backgroundColor: theme.colors.buBlue[5],
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <GraduationCap size={30} color="white" />
            </Box>
            <Title order={2}>Welcome to CheckHen</Title>
            <Text c="dimmed" ta="center">
              Please sign in with your BU account
            </Text>
            <Button onClick={() => signIn('google')} size="lg" fullWidth>
              Sign In with Google
            </Button>
          </Stack>
        </Card>
      </Box>
    );
  }

  // Show loading while checking auth
  if (status === 'loading') {
    return (
      <Box
        style={{
          height: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Text>Loading...</Text>
      </Box>
    );
  }

  // Redirect to /join if authenticated, check-in resolved, not checked in, and not in preview mode
  if (
    checkInResolved &&
    !isCheckedIn &&
    status === 'authenticated' &&
    router.isReady &&
    router.query.preview !== 'true'
  ) {
    router.push('/join');
    return (
      <Box
        style={{ height: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      >
        <Text>Loading...</Text>
      </Box>
    );
  }

  // The student's chat name, which opens the dialog to change it. Phones show it above
  // the chat, where it has the full width; the header has no room left there.
  const nameBadge = (
    <Tooltip label="Change your chat name">
      <Badge
        component="button"
        type="button"
        onClick={() => setChatNameOpen(true)}
        aria-label={`Your chat name is ${anonymousName}. Change it`}
        title={anonymousName ?? undefined}
        size={isPhone ? 'md' : 'lg'}
        variant="light"
        color="buBlue"
        tt="none"
        rightSection={<Pencil size={12} />}
        maw={isPhone ? '100%' : '16rem'}
        style={{ flexShrink: isPhone ? 1 : 0, minWidth: 0, cursor: 'pointer', minHeight: 44 }}
      >
        {anonymousName}
      </Badge>
    </Tooltip>
  );

  // Main checked-in view - Split screen layout
  return (
    <Box style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
      {/* Header */}
      <Paper p={isPhone ? 'xs' : 'md'} shadow="sm" withBorder style={{ borderRadius: 0 }}>
        <Group justify="space-between" wrap="nowrap">
          <Group wrap="nowrap" gap={isPhone ? 'xs' : 'md'} style={{ minWidth: 0 }}>
            <Tooltip label="Leave class" withArrow>
              <Box
                onClick={handleLeaveClass}
                style={{
                  width: 40,
                  height: 40,
                  flexShrink: 0,
                  borderRadius: '50%',
                  backgroundColor: theme.colors.buBlue[5],
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: 'pointer',
                }}
              >
                <GraduationCap size={20} color="white" />
              </Box>
            </Tooltip>
            <div style={{ minWidth: 0 }}>
              {/* On phones the logo stands for the name, leaving room for the icons. */}
              {!isPhone && <Title order={3}>CheckHen</Title>}
              <Text size="sm" c="dimmed" truncate>
                {currentClassName}
              </Text>
            </div>
          </Group>
          <Group gap={isPhone ? 4 : 'sm'} wrap="nowrap">
            {anonymousName && !isPhone && nameBadge}
            {anonymousName && (
              <ChatNameDialog
                opened={chatNameOpen}
                currentName={anonymousName}
                onClose={() => setChatNameOpen(false)}
                // Read the name back: a reset may have landed after this save.
                onChanged={() => fetchAnonymousName()}
              />
            )}
            {isPhone ? (
              <>
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  size={44}
                  aria-label="How CheckHen works"
                  component={Link}
                  href="/help/student"
                >
                  <HelpCircle size={20} />
                </ActionIcon>
                {alsoInstructs && (
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    size={44}
                    aria-label="Courses you instruct"
                    onClick={openDashboard}
                  >
                    <LayoutDashboard size={20} />
                  </ActionIcon>
                )}
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  size={44}
                  aria-label="Profile"
                  onClick={() => router.push('/profile')}
                >
                  <User size={20} />
                </ActionIcon>
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  size={44}
                  aria-label="Sign out"
                  onClick={handleSignOut}
                >
                  <LogOut size={20} />
                </ActionIcon>
              </>
            ) : (
              <>
                <Button
                  variant="subtle"
                  color="gray"
                  size="sm"
                  leftSection={<HelpCircle size={16} />}
                  component={Link}
                  href="/help/student"
                >
                  Help
                </Button>
                {alsoInstructs && (
                  <Button
                    variant="subtle"
                    color="gray"
                    size="sm"
                    leftSection={<LayoutDashboard size={16} />}
                    onClick={openDashboard}
                  >
                    Courses you instruct
                  </Button>
                )}
                <Button
                  variant="subtle"
                  color="gray"
                  size="sm"
                  leftSection={<User size={16} />}
                  onClick={() => router.push('/profile')}
                >
                  Profile
                </Button>
                <Button
                  variant="subtle"
                  color="gray"
                  size="sm"
                  leftSection={<LogOut size={16} />}
                  onClick={handleSignOut}
                >
                  Sign Out
                </Button>
              </>
            )}
          </Group>
        </Group>
      </Paper>

      {/* Class ended notification */}
      {classEnded && (
        <Alert
          icon={<AlertTriangle size={18} />}
          title="Class has ended"
          color="orange"
          withCloseButton
          onClose={() => setClassEnded(false)}
          style={{ borderRadius: 0, borderBottom: `1px solid ${theme.colors.orange[3]}` }}
        >
          The instructor has ended this class session.
        </Alert>
      )}

      {uplinkUnavailable && (
        <Alert
          icon={<AlertTriangle size={18} />}
          title="No uplink"
          color="red"
          style={{ borderRadius: 0 }}
        >
          This device has no internet access through the class network. Check in again or ask your
          instructor for help.
        </Alert>
      )}

      {examState && (
        <Alert
          icon={<AlertTriangle size={18} />}
          title="Exam mode"
          color={examState.failed && !examState.excused ? 'red' : 'blue'}
          style={{ borderRadius: 0 }}
        >
          {examState.failed
            ? examState.excused
              ? 'Your connection fail was excused.'
              : 'A connection fail was recorded. Raise your hand for the instructor.'
            : `Only these domains are available: ${examState.domains.join(', ')}.`}
        </Alert>
      )}

      {/* Main Content - Split screen */}
      <Flex
        direction={isPhone ? 'column' : 'row'}
        style={{ flex: 1, overflow: 'hidden', minHeight: 0 }}
      >
        {isPhone ? (
          // Phones: compact hand controls, plus a check while one is open.
          <Stack gap="xs" p="xs" style={{ borderBottom: `1px solid ${theme.colors.gray[3]}` }}>
            <Button
              size="md"
              fullWidth
              color={handRaised ? 'warning' : 'buBlue'}
              leftSection={<Hand size={20} />}
              onClick={toggleHandRaise}
              disabled={!currentClassName}
            >
              {handRaised ? 'Lower Hand' : 'Raise Hand'}
            </Button>
            <StudentCheck enabled={isCheckedIn && !!currentClassName} refreshSignal={checkSignal} />
          </Stack>
        ) : (
          /* Left Column - Controls (40%) */
          <Box
            style={{
              width: '40%',
              borderRight: `1px solid ${theme.colors.gray[3]}`,
              display: 'flex',
              flexDirection: 'column',
              padding: theme.spacing.md,
            }}
          >
            <Stack gap="md">
              {/* Hand Raise */}
              <Card padding="md">
                <Stack gap="sm">
                  <Title order={5}>Request to Speak</Title>
                  <Button
                    size="lg"
                    fullWidth
                    color={handRaised ? 'warning' : 'buBlue'}
                    leftSection={<Hand size={20} />}
                    onClick={toggleHandRaise}
                    disabled={!currentClassName}
                  >
                    {handRaised ? 'Lower Hand' : 'Raise Hand'}
                  </Button>
                </Stack>
              </Card>

              <StudentCheck
                enabled={isCheckedIn && !!currentClassName}
                refreshSignal={checkSignal}
              />
            </Stack>
          </Box>
        )}

        {/* Right Column - Chat (60%) */}
        <Box
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
          }}
        >
          <Paper p={isPhone ? 'xs' : 'md'} shadow="xs" withBorder style={{ borderRadius: 0 }}>
            <Title order={isPhone ? 5 : 4}>Class Discussion</Title>
            <Text size="sm" c="dimmed">
              Messages are shown with anonymous names
            </Text>
            {isPhone && anonymousName && (
              <Group gap="xs" wrap="nowrap" mt={4} style={{ minWidth: 0 }}>
                <Text size="sm" style={{ flexShrink: 0 }}>
                  You appear as
                </Text>
                {nameBadge}
              </Group>
            )}
          </Paper>

          {/* Messages */}
          <ScrollArea viewportRef={chatViewport} style={{ flex: 1 }} p="md">
            <Stack gap="sm">
              {messages.length === 0 ? (
                <Text size="sm" c="dimmed" ta="center" mt="xl">
                  No messages yet. Start the conversation!
                </Text>
              ) : (
                messages.map((msg) => {
                  const isOwnMessage = msg.isOwn;
                  return (
                    <Paper
                      key={msg.id}
                      data-message-id={msg.id}
                      className={highlightedId === msg.id ? jumpClasses.highlight : undefined}
                      p="sm"
                      radius="md"
                      bg={isOwnMessage ? theme.colors.buBlue[0] : theme.colors.gray[0]}
                      style={{
                        marginLeft: isOwnMessage ? 'auto' : 0,
                        marginRight: isOwnMessage ? 0 : 'auto',
                        maxWidth: '80%',
                      }}
                    >
                      <Group justify="space-between" mb={4}>
                        <Badge size="xs" variant="light" color={isOwnMessage ? 'buBlue' : 'gray'}>
                          {msg.anonymousName || 'Anonymous'}
                        </Badge>
                        <Text size="xs" c="dimmed">
                          {new Date(msg.createdAt).toLocaleTimeString()}
                        </Text>
                      </Group>
                      <Text size="sm">{msg.message}</Text>
                    </Paper>
                  );
                })
              )}
              <div ref={messagesEndRef} />
            </Stack>
          </ScrollArea>

          {/* Chat Input */}
          <Paper p="md" withBorder style={{ borderRadius: 0 }}>
            <Group gap="sm">
              <TextInput
                placeholder="Type a message..."
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={handleKeyDown}
                style={{ flex: 1 }}
                disabled={!currentClassName}
              />
              <Button
                onClick={sendChatMessage}
                disabled={!chatInput.trim() || !currentClassName}
                loading={sendingMessage}
                leftSection={<Send size={16} />}
              >
                Send
              </Button>
            </Group>
          </Paper>
        </Box>
      </Flex>
    </Box>
  );
}
