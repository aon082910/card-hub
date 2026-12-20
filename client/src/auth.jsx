import React, { createContext, useContext, useEffect, useState } from 'react';
import { api } from './api.js';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(undefined); // undefined = loading, null = logged out

  function refresh() {
    api.me().then(setUser).catch(() => setUser(null));
  }

  useEffect(refresh, []);

  async function login(username, password) {
    const u = await api.login(username, password);
    setUser(u);
    return u;
  }

  // First login, or after reset-password: claim an account with the setup code from the server log.
  async function setup(data) {
    const u = await api.setup(data);
    setUser(u);
    return u;
  }

  async function register(username, password) {
    const u = await api.register(username, password);
    setUser(u);
    return u;
  }

  async function logout() {
    await api.logout();
    setUser(null);
  }

  return (
    <AuthContext.Provider value={{ user, login, setup, register, logout, refresh }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
