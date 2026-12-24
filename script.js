document.addEventListener('DOMContentLoaded', () => {
    const postForm = document.getElementById('post-form');
    const forumFeed = document.getElementById('forum-feed');
    const pendingFeed = document.getElementById('pending-feed');
    const adminDashboard = document.getElementById('admin-dashboard');
    const adminLoginBtn = document.getElementById('admin-login-btn');
    const successMsg = document.getElementById('success-message');
    const filterButtons = document.querySelectorAll('.cat-btn');
    const submitBtn = postForm.querySelector('button');
    const submitLabel = submitBtn.textContent;

    // Match the limits the server enforces
    document.getElementById('post-title').maxLength = 100;
    document.getElementById('post-content').maxLength = 2000;

    const API_URL = 'https://forum-v1.onrender.com';

    let isAdmin = false;
    let adminPassword = null;   // kept in memory only, gone when the page closes
    let cachedPosts = [];       // approved posts (public)
    let pendingPosts = [];      // pending posts (admin only)
    let currentCategory = 'All';

    // ---------- helpers ----------

    // Talks to the Render server. Adds the admin password header when asked.
    async function api(path, { method = 'GET', body, admin = false } = {}) {
        const headers = {};
        if (body) headers['Content-Type'] = 'application/json';
        if (admin) headers['x-admin-password'] = adminPassword;

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 70000); // Render's free tier can take ~1 min to wake up

        try {
            const response = await fetch(`${API_URL}${path}`, {
                method,
                headers,
                signal: controller.signal,
                body: body ? JSON.stringify(body) : undefined
            });

            let data = null;
            try { data = await response.json(); } catch (e) { /* no JSON body */ }

            if (!response.ok) {
                const err = new Error((data && data.error) || `Server responded with ${response.status}`);
                err.status = response.status;
                throw err;
            }
            return data;
        } catch (e) {
            if (e.name === 'AbortError') throw new Error('The server took too long to respond. Please try again.');
            if (e.name === 'TypeError') throw new Error('Could not reach the server. Please check your connection.');
            throw e;
        } finally {
            clearTimeout(timer);
        }
    }

    // Builds an element with plain TEXT (never HTML), so posts can't inject scripts
    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }

    // New posts store YYYY-MM-DD; older posts may hold whatever text the browser made
    function formatDate(raw) {
        const m = String(raw || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString();
        return String(raw || '');
    }

    function logoutAdmin() {
        isAdmin = false;
        adminPassword = null;
        pendingPosts = [];
        adminDashboard.classList.add('hidden');
        pendingFeed.innerHTML = '';
        adminLoginBtn.textContent = 'Admin Login';
    }

    function handleAdminError(error) {
        if (error.status === 401) {
            logoutAdmin();
            alert('Your admin session is no longer valid. Please log in again.');
        } else {
            alert('Error: ' + error.message);
        }
    }

    // ---------- category buttons ----------
    filterButtons.forEach(btn => {
        btn.addEventListener('click', () => {
            filterButtons.forEach(b => b.classList.remove('active'));
            btn.classList.add('active');

            currentCategory = btn.getAttribute('data-category');
            renderPosts();
        });
    });

    fetchPosts();

    // ---------- 1. Submit a post ----------
    postForm.addEventListener('submit', async function (e) {
        e.preventDefault();

        submitBtn.disabled = true;
        submitBtn.textContent = 'Sending...';

        try {
            await api('/posts', {
                method: 'POST',
                body: {
                    title: document.getElementById('post-title').value,
                    category: document.getElementById('post-category').value,
                    content: document.getElementById('post-content').value
                }
            });

            postForm.reset();
            successMsg.textContent = 'Thanks! Your post will appear once it has been approved.';
            successMsg.classList.remove('hidden');
            setTimeout(() => successMsg.classList.add('hidden'), 5000);

            if (isAdmin) loadPending().catch(handleAdminError);
        } catch (error) {
            alert('Error submitting post: ' + error.message);
        } finally {
            submitBtn.disabled = false;
            submitBtn.textContent = submitLabel;
        }
    });

    // ---------- 2. Admin login (checked by the SERVER, not in the browser) ----------
    adminLoginBtn.addEventListener('click', async () => {
        if (isAdmin) {
            logoutAdmin();
            return;
        }

        const password = prompt('Enter Admin Password:');
        if (!password) return; // cancelled

        adminPassword = password;
        try {
            const data = await api('/admin/posts', { admin: true });
            isAdmin = true;
            pendingPosts = Array.isArray(data) ? data : [];
            adminDashboard.classList.remove('hidden');
            adminLoginBtn.textContent = 'Logout Admin';
            renderPending();
        } catch (error) {
            adminPassword = null;
            if (error.status === 401) alert('Incorrect password');
            else alert('Could not log in: ' + error.message);
        }
    });

    // ---------- 3. Load posts ----------
    async function fetchPosts() {
        forumFeed.innerHTML = '<p>Loading posts...</p>';
        // The free Render server sleeps when nobody visits; tell people why it is slow
        const slowTimer = setTimeout(() => {
            forumFeed.innerHTML = '<p>Waking up the server... this can take up to a minute on the first visit.</p>';
        }, 4000);

        try {
            const data = await api('/posts');
            cachedPosts = Array.isArray(data) ? data : [];
            renderPosts();
        } catch (error) {
            forumFeed.innerHTML = '';
            const msg = el('p', null, 'Failed to load posts. Error: ' + error.message);
            msg.style.color = 'red';
            forumFeed.appendChild(msg);
        } finally {
            clearTimeout(slowTimer);
        }
    }

    async function loadPending() {
        if (!isAdmin) return;
        const data = await api('/admin/posts', { admin: true });
        pendingPosts = Array.isArray(data) ? data : [];
        renderPending();
    }

    // ---------- 4. Render ----------
    function renderPosts() {
        forumFeed.innerHTML = '';

        const approved = cachedPosts.filter(p => p.status === 'approved');
        const filtered = currentCategory === 'All'
            ? approved
            : approved.filter(p => p.category && p.category.trim().toLowerCase() === currentCategory.trim().toLowerCase());

        if (filtered.length === 0) {
            forumFeed.appendChild(el('p', null, currentCategory === 'All'
                ? 'No posts yet.'
                : `No posts found in category "${currentCategory}".`));
            return;
        }
        filtered.forEach(post => forumFeed.appendChild(createPostHTML(post, false)));
    }

    function renderPending() {
        pendingFeed.innerHTML = '';
        if (!isAdmin) return;

        if (pendingPosts.length === 0) {
            pendingFeed.appendChild(el('p', null, 'No posts pending approval.'));
            return;
        }
        pendingPosts.forEach(post => pendingFeed.appendChild(createPostHTML(post, true)));
    }

    // Builds one post card (all text is inserted as text, never as HTML)
    function createPostHTML(post, isPendingAdminView) {
        const div = el('div', 'forum-post');
        div.appendChild(el('span', 'category-tag', post.category));
        div.appendChild(el('h3', null, post.title));
        div.appendChild(el('div', 'post-meta', 'Submitted on ' + formatDate(post.date)));

        const body = el('p', null, post.content);
        body.style.whiteSpace = 'pre-wrap';
        body.style.overflowWrap = 'anywhere';
        div.appendChild(body);

        if (isPendingAdminView) {
            const approveBtn = el('button', 'approve-btn', 'Approve Post');
            approveBtn.addEventListener('click', () => moderatePost(post.id, 'approved'));
            const rejectBtn = el('button', 'reject-btn', 'Reject / Delete');
            rejectBtn.addEventListener('click', () => moderatePost(post.id, 'rejected'));
            div.appendChild(approveBtn);
            div.appendChild(rejectBtn);
        }
        return div;
    }

    // ---------- 5. Admin actions ----------
    async function moderatePost(id, action) {
        if (action === 'rejected' && !confirm('Delete this post permanently?')) return;

        try {
            await api(action === 'approved' ? '/approve' : '/delete', {
                method: 'POST',
                body: { id },
                admin: true
            });

            // Update the screen right away instead of re-downloading everything
            const post = pendingPosts.find(p => p.id === id);
            pendingPosts = pendingPosts.filter(p => p.id !== id);
            if (action === 'approved' && post) {
                cachedPosts = [{ ...post, status: 'approved' }, ...cachedPosts].sort((a, b) => b.id - a.id);
            }
            renderPosts();
            renderPending();
        } catch (error) {
            if (error.status === 401) handleAdminError(error);
            else alert('Error updating post: ' + error.message);
        }
    }
});
