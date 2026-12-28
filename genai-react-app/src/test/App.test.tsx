import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import App from '../App';

import { mockOnboardResponse } from './fixtures/customerProfile';
import { onboardCustomer } from '../services/onboardUserService';
import { answerCalls } from './utils/answerCalls';

jest.mock('../services/onboardUserService', () => ({
  onboardCustomer: jest.fn()
}));

test('renders App shell and verifies authenticated state', async () => {
  answerCalls({
    'GET /health': {},
    'GET /api/v1/providers': { providers: [] },
    'GET /api/v1/agents': { agents: [] },
    'GET /api/v1/conversations': { conversations: [], lastEvaluatedKey: null },
    'GET /api/v1/conversations/pinned': { conversations: [] },
    'GET /api/v1/projects': { projects: [] },
    'GET /api/v1/models': { aiVendorModelList: [] },
    'GET /api/v1/request-agents': { entries: [] },
    'GET /api/v1/instructions': { instructions: [] },
  });
  (onboardCustomer as jest.Mock).mockResolvedValue(mockOnboardResponse);

  render(
    <MemoryRouter>
      <App />
    </MemoryRouter>
  );

  // Verify AuthContext triggers onboarding
  await waitFor(() => {
    expect(onboardCustomer).toHaveBeenCalled();
  });

  // App redirects / -> /chat -> ChatPage -> Navbar
  // Navbar waits for Auth -> Onboard -> Authenticated
  const avatarImage = await screen.findByTestId('user-avatar-button-image', {}, { timeout: 10000 });
  expect(avatarImage).toBeInTheDocument();
  expect(avatarImage).toHaveAttribute('alt', 'Test User');
});
