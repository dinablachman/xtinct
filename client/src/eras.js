// Presentation for an era descriptor from the server. The cutover dates live in
// server/era.js; this file only maps that descriptor onto labels and chrome.

const TABS = {
  updates: ['Updates', 'Replies'],
  tweets: ['Tweets', 'Tweets & replies'],
  posts: ['Posts', 'Replies'],
}

export function presentEra(era) {
  const id = era?.id || 'column'
  const noun = era?.noun || 'tweets'
  const [tabPosts, tabReplies] = TABS[noun] || TABS.tweets
  const lower = id === 'foundational' || id === 'circular'
  return {
    id,
    font: era?.font || 'system',
    favorite: era?.favorite || 'heart',
    noun,
    showActions: id !== 'foundational' && id !== 'cover',
    showViews: id === 'x',
    outline: id === 'column' || id === 'x',
    tabPosts,
    tabReplies,
    following: lower ? 'following' : 'Following',
    followers: lower ? 'followers' : 'Followers',
    determined: Boolean(era?.determined),
    postedAt: era?.postedAt || null,
  }
}
