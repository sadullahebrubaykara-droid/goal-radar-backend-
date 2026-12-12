
import React from 'react';
import { View, Text, StyleSheet, ScrollView, StatusBar } from 'react-native';

export default function HomeScreen() {
  return (
      <ScrollView style={styles.container}>
            <StatusBar barStyle="light-content" />
                  <View style={styles.header}>
                          <Text style={styles.logo}>⚽ GOAL RADAR</Text>
                                  <Text style={styles.subtitle}>AKILLI CANLI GOL ANALİZİ</Text>
                                        </View>

                                              <View style={styles.hero}>
                                                      <Text style={styles.heroTitle}>MAÇ ANALİZ MERKEZİ</Text>
                                                              <Text style={styles.heroText}>Canlı maçları takip et. Gol ihtimallerini analiz et.</Text>
                                                                    </View>

                                                                          <Text style={styles.section}>CANLI ANALİZ</Text>

                                                                                <View style={styles.card}>
                                                                                        <Text style={styles.live}>● SİSTEM HAZIR</Text>
                                                                                                <Text style={styles.team}>Ev Sahibi  -  Deplasman</Text>
                                                                                                        <Text style={styles.score}>0 - 0</Text>
                                                                                                                <Text style={styles.minute}>00:00</Text>
                                                                                                                        <Text style={styles.info}>Henüz canlı maç verisi bağlanmadı.</Text>
                                                                                                                              </View>

                                                                                                                                    <Text style={styles.section}>GOL OLASILIĞI</Text>

                                                                                                                                          <View style={styles.card}>
                                                                                                                                                  <Text style={styles.label}>İlk Yarı Gol İhtimali</Text>
                                                                                                                                                          <Text style={styles.percent}>--%</Text>
                                                                                                                                                                  <Text style={styles.label}>Maçın Kalanında Gol İhtimali</Text>
                                                                                                                                                                          <Text style={styles.percent}>--%</Text>
                                                                                                                                                                                  <Text style={styles.info}>Gerçek maç verileri bağlandığında hesaplanacak.</Text>
                                                                                                                                                                                        </View>

                                                                                                                                                                                              <View style={styles.footer}>
                                                                                                                                                                                                      <Text style={styles.footerText}>GOAL RADAR • SMART MATCH ANALYSIS</Text>
                                                                                                                                                                                                            </View>
                                                                                                                                                                                                                </ScrollView>
                                                                                                                                                                                                                  );
                                                                                                                                                                                                                  }

                                                                                                                                                                                                                  const styles = StyleSheet.create({
                                                                                                                                                                                                                    container: { flex: 1, backgroundColor: '#080D18', padding: 18 },
                                                                                                                                                                                                                      header: { marginTop: 35, marginBottom: 25 },
                                                                                                                                                                                                                        logo: { color: '#FFFFFF', fontSize: 30, fontWeight: '900' },
                                                                                                                                                                                                                          subtitle: { color: '#00DFA5', fontSize: 11, marginTop: 5, letterSpacing: 2 },
                                                                                                                                                                                                                            hero: { backgroundColor: '#14243B', padding: 22, borderRadius: 18, marginBottom: 25 },
                                                                                                                                                                                                                              heroTitle: { color: '#00DFA5', fontSize: 19, fontWeight: 'bold' },
                                                                                                                                                                                                                                heroText: { color: '#D5DCE8', marginTop: 10, fontSize: 13 },
                                                                                                                                                                                                                                  section: { color: '#FFFFFF', fontSize: 16, fontWeight: 'bold', marginBottom: 12, marginTop: 10 },
                                                                                                                                                                                                                                    card: { backgroundColor: '#111C2E', borderRadius: 18, padding: 20, marginBottom: 20 },
                                                                                                                                                                                                                                      live: { color: '#00DFA5', fontWeight: 'bold', fontSize: 12 },
                                                                                                                                                                                                                                        team: { color: '#FFFFFF', textAlign: 'center', marginTop: 20, fontSize: 16 },
                                                                                                                                                                                                                                          score: { color: '#FFFFFF', textAlign: 'center', fontSize: 42, fontWeight: 'bold' },
                                                                                                                                                                                                                                            minute: { color: '#00DFA5', textAlign: 'center', fontSize: 16 },
                                                                                                                                                                                                                                              info: { color: '#8493A8', fontSize: 12, textAlign: 'center', marginTop: 15 },
                                                                                                                                                                                                                                                label: { color: '#D5DCE8', fontSize: 14, marginTop: 10 },
                                                                                                                                                                                                                                                  percent: { color: '#00DFA5', fontSize: 32, fontWeight: 'bold', marginTop: 5 },
                                                                                                                                                                                                                                                    footer: { padding: 20, alignItems: 'center' },
                                                                                                                                                                                                                                                      footerText: { color: '#64748B', fontSize: 10 }
                                                                                                                                                                                                                                                      });


                                                                                                                                                                                                                                                      